import Foundation
import NIOConcurrencyHelpers
import NIOCore
import NIOSSH
import NIOTransportServices
import Network

/// One hop of a connection with its credentials.
public struct SSHEndpoint: Sendable {
    public var name: String
    public var hostname: String
    public var port: Int
    public var username: String
    public var privateKey: ParsedPrivateKey?
    public var password: String?

    public init(
        name: String, hostname: String, port: Int, username: String, privateKey: ParsedPrivateKey? = nil,
        password: String? = nil
    ) {
        self.name = name
        self.hostname = hostname
        self.port = port
        self.username = username
        self.privateKey = privateKey
        self.password = password
    }
}

/// An authenticated SSH connection, tunnelled through jump hosts if there are any.
/// When the target or any hop closes, all of them are closed.
public final class SSHConnection: Sendable {
    /// TCP connect, directly or through a jump host.
    static let connectTimeout = TimeAmount.seconds(20)
    /// Key exchange and authentication; paused while the user checks a host key.
    static let handshakeTimeout = TimeAmount.seconds(30)

    private let hops: HopList
    private let target: Channel

    private init(hops: HopList, target: Channel) {
        self.hops = hops
        self.target = target
    }

    /// - Parameter chain: outermost jump host first, target last.
    public static func connect(chain: [SSHEndpoint], verifier: HostKeyVerifier) async throws -> SSHConnection {
        precondition(!chain.isEmpty)
        let hops = HopList()
        return try await withTaskCancellationHandler {
            var previous: Channel?
            for (index, endpoint) in chain.enumerated() {
                let handshake = Handshake(endpoint: endpoint, verifier: verifier)
                do {
                    let channel: Channel
                    if let previous {
                        channel = try await openTunnel(through: previous, to: endpoint, handshake: handshake, hops: hops)
                    } else {
                        channel = try await openTCP(to: endpoint, handshake: handshake, hops: hops)
                    }
                    try await handshake.completed.futureResult.get()
                    previous = channel
                } catch {
                    // A failed connect only reports a generic error; the handshake may know the reason.
                    handshake.completed.fail(error)
                    var reason = error
                    do { try await handshake.completed.futureResult.get() } catch { reason = error }
                    hops.closeAll()
                    if Task.isCancelled { throw CancellationError() }
                    let wrapped = SSHError.wrap(reason, host: endpoint.hostname, port: endpoint.port)
                    guard index < chain.count - 1 else { throw wrapped }
                    throw SSHError.jumpHost(endpoint.name, wrapped.localizedDescription)
                }
            }
            hops.closeTogether()
            return SSHConnection(hops: hops, target: previous!)
        } onCancel: {
            hops.closeAll()
        }
    }

    public func close() { hops.closeAll() }

    /// Returns once the connection is gone, whoever closed it.
    public func waitUntilClosed() async { try? await target.closeFuture.get() }

    public func openShell(columns: Int, rows: Int) async throws -> SSHShell {
        let replies = RequestReplies()
        let output = ShellOutput()
        let channel = try await Self.openChannel(on: target, type: .session) { child in
            try child.pipeline.syncOperations.addHandlers([replies, output])
        }
        do {
            let pty = SSHChannelRequestEvent.PseudoTerminalRequest(
                wantReply: true, term: "xterm-256color", terminalCharacterWidth: columns, terminalRowHeight: rows,
                terminalPixelWidth: 0, terminalPixelHeight: 0, terminalModes: SSHTerminalModes([:]))
            try await replies.send(pty, on: channel, failure: "Der Server hat das Terminal (PTY) abgelehnt.")
            // Most servers only accept LC_* and LANG; a refusal has no consequences.
            let locale = SSHChannelRequestEvent.EnvironmentRequest(wantReply: false, name: "LANG", value: "en_US.UTF-8")
            channel.triggerUserOutboundEvent(locale, promise: nil)
            try await replies.send(
                SSHChannelRequestEvent.ShellRequest(wantReply: true), on: channel,
                failure: "Der Server hat die Shell abgelehnt.")
        } catch {
            channel.close(promise: nil)
            throw error
        }
        return SSHShell(channel: channel, output: output)
    }

    public func openSFTP() async throws -> SFTPClient {
        let replies = RequestReplies()
        let handler = SFTPHandler()
        let channel = try await Self.openChannel(on: target, type: .session) { child in
            try child.pipeline.syncOperations.addHandlers([replies, handler])
        }
        do {
            try await replies.send(
                SSHChannelRequestEvent.SubsystemRequest(subsystem: "sftp", wantReply: true), on: channel,
                failure: "Der Server bietet kein SFTP an.")
            let client = SFTPClient(channel: channel, handler: handler)
            try await client.start()
            return client
        } catch {
            channel.close(promise: nil)
            throw error
        }
    }

    // MARK: Opening channels

    private static func openTCP(
        to endpoint: SSHEndpoint, handshake: Handshake, hops: HopList
    ) async throws -> Channel {
        // Detects dead connections (network change, sleeping device) without an open request.
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 15
        tcp.keepaliveInterval = 5
        tcp.keepaliveCount = 3

        return try await NIOTSConnectionBootstrap(group: NIOTSEventLoopGroup.singleton)
            .tcpOptions(tcp)
            .connectTimeout(connectTimeout)
            .channelInitializer { channel in
                channel.eventLoop.makeCompletedFuture {
                    hops.append(channel)
                    try handshake.install(on: channel)
                }
            }
            .connect(host: endpoint.hostname, port: endpoint.port)
            .get()
    }

    private static func openTunnel(
        through jump: Channel, to endpoint: SSHEndpoint, handshake: Handshake, hops: HopList
    ) async throws -> Channel {
        let target = SSHChannelType.DirectTCPIP(
            targetHost: endpoint.hostname, targetPort: endpoint.port,
            originatorAddress: try SocketAddress(ipAddress: "127.0.0.1", port: 0))
        do {
            return try await openChannel(on: jump, type: .directTCPIP(target)) { child in
                hops.append(child)
                try child.pipeline.syncOperations.addHandler(TunnelCodec())
                try handshake.install(on: child)
            }
        } catch let error as SSHError {
            throw error
        } catch {
            throw SSHError.unreachable(
                "Der Jump-Host konnte \(endpoint.hostname):\(endpoint.port) nicht erreichen.")
        }
    }

    private static func openChannel(
        on parent: Channel, type: SSHChannelType, setUp: @escaping @Sendable (Channel) throws -> Void
    ) async throws -> Channel {
        let promise = parent.eventLoop.makePromise(of: Channel.self)
        let timeout = parent.eventLoop.scheduleTask(in: connectTimeout) {
            promise.fail(SSHError.timeout("Zeitüberschreitung: Der Server hat keinen Kanal geöffnet."))
        }
        promise.futureResult.whenComplete { _ in timeout.cancel() }
        parent.eventLoop.execute {
            guard parent.isActive, let ssh = try? parent.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
            else { return promise.fail(SSHError.closed) }
            ssh.createChannel(promise, channelType: type) { child, _ in
                child.eventLoop.makeCompletedFuture { try setUp(child) }
            }
        }
        return try await promise.futureResult.get()
    }
}

/// All channels of a connection attempt, so that it can be cancelled at any point.
private final class HopList: Sendable {
    private let state = NIOLockedValueBox((channels: [Channel](), closed: false))

    func append(_ channel: Channel) {
        let closed = state.withLockedValue {
            $0.channels.append(channel)
            return $0.closed
        }
        if closed { channel.close(promise: nil) }
    }

    func closeAll() {
        let channels = state.withLockedValue {
            $0.closed = true
            return $0.channels
        }
        for channel in channels.reversed() { channel.close(promise: nil) }
    }

    func closeTogether() {
        for channel in state.withLockedValue({ $0.channels }) {
            channel.closeFuture.whenComplete { _ in self.closeAll() }
        }
    }
}

/// Drives host key check and authentication of one hop. Confined to the channel's event loop.
private final class Handshake: ChannelInboundHandler, NIOSSHClientServerAuthenticationDelegate,
    NIOSSHClientUserAuthenticationDelegate, @unchecked Sendable
{
    typealias InboundIn = Any

    let completed: EventLoopPromise<Void>
    private let endpoint: SSHEndpoint
    private let verifier: HostKeyVerifier
    private var channel: Channel?
    private var timer: Scheduled<Void>?
    private var finished = false
    private var offers: [(NIOSSHAvailableUserAuthenticationMethods, NIOSSHUserAuthenticationOffer.Offer)] = []

    init(endpoint: SSHEndpoint, verifier: HostKeyVerifier) {
        self.endpoint = endpoint
        self.verifier = verifier
        completed = NIOTSEventLoopGroup.singleton.next().makePromise()
        if let key = endpoint.privateKey?.key {
            offers.append((.publicKey, .privateKey(.init(privateKey: key))))
        }
        if let password = endpoint.password, !password.isEmpty {
            offers.append((.password, .password(.init(password: password))))
            offers.append((.keyboardInteractive, .keyboardInteractive(.init(password: password))))
        }
    }

    func install(on channel: Channel) throws {
        self.channel = channel
        let configuration = SSHClientConfiguration(userAuthDelegate: self, serverAuthDelegate: self)
        let ssh = NIOSSHHandler(
            role: .client(configuration), allocator: channel.allocator,
            // Forwarded channels are never requested, so a server has no business opening any.
            inboundChildChannelInitializer: nil)
        try channel.pipeline.syncOperations.addHandlers([ssh, self])
    }

    private func finish(_ result: Result<Void, Error>) {
        timer?.cancel()
        guard !finished else { return }
        finished = true
        completed.completeWith(result)
        if case .failure = result { channel?.close(promise: nil) }
    }

    private func startTimer() {
        guard !finished, let channel else { return }
        timer?.cancel()
        timer = channel.eventLoop.scheduleTask(in: SSHConnection.handshakeTimeout) {
            self.finish(.failure(SSHError.timeout(
                "Zeitüberschreitung beim SSH-Handshake mit \(self.endpoint.hostname):\(self.endpoint.port).")))
        }
    }

    // MARK: Channel events

    func channelActive(context: ChannelHandlerContext) {
        startTimer()
        context.fireChannelActive()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is UserAuthSuccessEvent:
            finish(.success(()))
        case let waiting as NIOTSNetworkEvents.WaitingForConnectivity where SSHError.isFinal(waiting.transientError):
            finish(.failure(waiting.transientError))
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        finish(.failure(error))
        context.close(promise: nil)
    }

    func channelInactive(context: ChannelHandlerContext) {
        finish(.failure(SSHError.handshake("Die Verbindung wurde vor dem Abschluss der Anmeldung geschlossen.")))
        context.fireChannelInactive()
    }

    // MARK: Delegates

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        timer?.cancel()
        let loop = validationCompletePromise.futureResult.eventLoop
        Task {
            let result: Result<Void, Error>
            do {
                try await verifier.verify(HostKey(hostKey), hostname: endpoint.hostname, port: endpoint.port)
                result = .success(())
            } catch {
                result = .failure(error)
            }
            loop.execute {
                if case .failure = result { self.finish(result) } else { self.startTimer() }
                validationCompletePromise.completeWith(result)
            }
        }
    }

    func nextAuthenticationType(
        availableMethods: NIOSSHAvailableUserAuthenticationMethods,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        while !offers.isEmpty {
            let (method, offer) = offers.removeFirst()
            guard availableMethods.contains(method) else { continue }
            nextChallengePromise.succeed(.init(username: endpoint.username, serviceName: "", offer: offer))
            return
        }
        finish(.failure(SSHError.authenticationFailed))
        nextChallengePromise.fail(SSHError.authenticationFailed)
    }
}

/// Lets a second SSH connection run inside a direct-tcpip channel.
private final class TunnelCodec: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias InboundOut = ByteBuffer
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard message.type == .channel, case .byteBuffer(let buffer) = message.data else { return }
        context.fireChannelRead(wrapInboundOut(buffer))
    }

    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        let message = SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))
        context.write(wrapOutboundOut(message), promise: promise)
    }
}

/// Matches success and failure replies to channel requests. Confined to the channel's event loop.
private final class RequestReplies: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = SSHChannelData

    private var waiting: [(promise: EventLoopPromise<Void>, failure: String)] = []

    func send<Event: Sendable>(_ event: Event, on channel: Channel, failure: String) async throws {
        try await channel.eventLoop.flatSubmit {
            let promise = channel.eventLoop.makePromise(of: Void.self)
            guard channel.isActive else {
                promise.fail(SSHError.closed)
                return promise.futureResult
            }
            self.waiting.append((promise, failure))
            channel.triggerUserOutboundEvent(event, promise: nil)
            return promise.futureResult
        }.get()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is ChannelSuccessEvent where !waiting.isEmpty:
            waiting.removeFirst().promise.succeed(())
        case is ChannelFailureEvent where !waiting.isEmpty:
            let request = waiting.removeFirst()
            request.promise.fail(SSHError.channel(request.failure))
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        for request in waiting { request.promise.fail(SSHError.closed) }
        waiting = []
        context.fireChannelInactive()
    }
}
