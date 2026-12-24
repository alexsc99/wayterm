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

    /// The account on its server, for what is remembered about the login.
    public var login: String { "\(username)@\(hostname.lowercased()):\(port)" }
}

/// How long a login waits for the server; shorter in tests.
public struct LoginTimes: Sendable {
    /// Texts without a question are shown if the server still waits after this time.
    var text = Duration.seconds(1)
    /// A longer reaction to keyboard-interactive has probably waited for the user, who confirms the login in an app.
    var person = Duration.seconds(5)
    /// Longest wait; paused while the user answers a question. OpenSSH itself gives up after this time by default.
    var answer = Duration.seconds(120)

    public init() {}
}

/// An authenticated SSH connection, tunnelled through jump hosts if there are any.
/// When the target or any hop closes, all of them are closed.
public final class SSHConnection: Sendable {
    /// TCP connect, directly or through a jump host.
    static let connectTimeout = TimeAmount.seconds(20)
    /// Version and key exchange; paused while the user checks a host key.
    static let handshakeTimeout = TimeAmount.seconds(30)

    /// Whether the login needed the user, for example a code or a confirmation in an app. Then only they can
    /// repeat it. The password alone does not count, see `TypedPasswords`.
    public let neededUser: Bool
    private let hops: HopList
    private let target: Channel

    private init(hops: HopList, target: Channel, neededUser: Bool) {
        self.hops = hops
        self.target = target
        self.neededUser = neededUser
        hops.join(self)
    }

    /// - Parameters:
    ///   - chain: outermost jump host first, target last.
    ///   - passwords: take the place of missing ones in the chain. What the user types is added.
    ///   - answers: asked for everything else that the server wants to know.
    public static func connect(
        chain: [SSHEndpoint], verifier: HostKeyVerifier, passwords: TypedPasswords = TypedPasswords(),
        times: LoginTimes = LoginTimes(), answers: @escaping LoginAnswers = { _ in throw SSHError.loginRequired }
    ) async throws -> SSHConnection {
        precondition(!chain.isEmpty)
        let hops = HopList()
        return try await withTaskCancellationHandler {
            var previous: Channel?
            var neededUser = false
            for (index, endpoint) in chain.enumerated() {
                let handshake = Handshake(
                    endpoint: endpoint, verifier: verifier, passwords: passwords, times: times, answers: answers)
                do {
                    let channel: Channel
                    if let previous {
                        channel = try await openTunnel(through: previous, to: endpoint, handshake: handshake, hops: hops)
                    } else {
                        channel = try await openTCP(to: endpoint, handshake: handshake, hops: hops)
                    }
                    if try await handshake.completed.futureResult.get() { neededUser = true }
                    previous = channel
                } catch {
                    // A failed connect only reports a generic error; the handshake may know the reason.
                    handshake.completed.fail(error)
                    var reason = error
                    do { _ = try await handshake.completed.futureResult.get() } catch { reason = error }
                    hops.closeAll()
                    if Task.isCancelled || reason is CancellationError { throw CancellationError() }
                    let wrapped = SSHError.wrap(reason, host: endpoint.hostname, port: endpoint.port)
                    guard index < chain.count - 1 else { throw wrapped }
                    throw SSHError.jumpHost(
                        endpoint.name, wrapped as? SSHError ?? .handshake(wrapped.localizedDescription))
                }
            }
            hops.closeTogether()
            return SSHConnection(hops: hops, target: previous!, neededUser: neededUser)
        } onCancel: {
            hops.closeAll()
        }
    }

    /// The same connection for another user. It stays open until all of them have closed it.
    public func share() -> SSHConnection { SSHConnection(hops: hops, target: target, neededUser: neededUser) }

    public func close() { hops.leave(self) }

    /// False after a connection loss.
    public var isActive: Bool { target.isActive }

    /// Returns once the connection is gone, whoever closed it.
    public func waitUntilClosed() async { try? await target.closeFuture.get() }

    public func openShell(columns: Int, rows: Int) async throws -> SSHShell {
        let replies = RequestReplies()
        let output = ShellOutput()
        let channel = try await openSession { child in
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
        let channel = try await openSession { child in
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

    /// Fails with `SSHError.noChannel` if a new connection may help, although this one still works.
    private func openSession(_ setUp: @escaping @Sendable (Channel) throws -> Void) async throws -> Channel {
        do {
            return try await Self.openChannel(on: target, type: .session, setUp: setUp)
        } catch {
            throw isActive ? SSHError.noChannel : .closed
        }
    }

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

/// All channels of a connection attempt, so that it can be cancelled at any point, and later the users of
/// the connection.
private final class HopList: Sendable {
    private let state = NIOLockedValueBox((channels: [Channel](), users: Set<ObjectIdentifier>(), closed: false))

    func append(_ channel: Channel) {
        let closed = state.withLockedValue {
            $0.channels.append(channel)
            return $0.closed
        }
        if closed { channel.close(promise: nil) }
    }

    func join(_ user: SSHConnection) { state.withLockedValue { _ = $0.users.insert(ObjectIdentifier(user)) } }

    /// Also works for somebody who has already left.
    func leave(_ user: SSHConnection) {
        let isUnused = state.withLockedValue {
            $0.users.remove(ObjectIdentifier(user))
            return $0.users.isEmpty
        }
        if isUnused { closeAll() }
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
    typealias Method = NIOSSHAvailableUserAuthenticationMethods

    private struct Attempt {
        let method: Method
        /// The password of the account was given. Another prompt for a password means something else.
        var usesPassword: Bool
        /// The user has typed something for this attempt.
        var usesInput = false
    }

    /// Logins that took the password only by keyboard-interactive. The password method would be one more
    /// failed login on the server each time, which tools like fail2ban count.
    private static let interactiveLogins = NIOLockedValueBox(Set<String>())

    /// Succeeds with whether the user was needed.
    let completed: EventLoopPromise<Bool>
    private let endpoint: SSHEndpoint
    private let verifier: HostKeyVerifier
    private let passwords: TypedPasswords
    private let times: LoginTimes
    private let answers: LoginAnswers
    private var channel: Channel?
    private var timer: Scheduled<Void>?
    private var finished = false
    /// Waits for the user, who checks a host key or answers a question of the login.
    private var question: Task<Void, Never>?
    /// Shows a text without a question while the server waits.
    private var notice: Task<Void, Never>?

    /// Ways to log in, in the order in which they are tried.
    private let methods: [Method]
    private var untried: [Method]
    private var attempt: Attempt?
    private var hasAskedForMethods = false
    private var neededUser = false
    /// Used if none is stored with the host.
    private var typedPassword: String?
    /// Since when the server owes a reaction to keyboard-interactive.
    private var waitingSince: ContinuousClock.Instant?
    /// What the server has said since the last question, and why the next one is asked.
    private var serverText = ""
    private var hint: String?

    init(
        endpoint: SSHEndpoint, verifier: HostKeyVerifier, passwords: TypedPasswords, times: LoginTimes,
        answers: @escaping LoginAnswers
    ) {
        self.endpoint = endpoint
        self.verifier = verifier
        self.passwords = passwords
        self.times = times
        self.answers = answers
        completed = NIOTSEventLoopGroup.singleton.next().makePromise()
        typedPassword = passwords[endpoint.login]
        // Without a stored password the server should ask for it itself, because it may also want a code.
        let asksFirst = endpoint.password == nil
            || Self.interactiveLogins.withLockedValue { $0.contains(endpoint.login) }
        methods = (endpoint.privateKey == nil ? [] : [.publicKey])
            + (asksFirst ? [.keyboardInteractive, .password] : [.password, .keyboardInteractive])
        untried = methods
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
        serverReacted()
        question?.cancel()
        switch result {
        case .success:
            completed.succeed(neededUser)
        case .failure(let error):
            let interrupted = SSHError.handshake(
                "Die Verbindung wurde getrennt, während Wayterm auf deine Eingabe gewartet hat. Viele Server warten höchstens zwei Minuten.")
            completed.fail(question == nil ? error : interrupted)
            channel?.close(promise: nil)
        }
    }

    private func startTimer(_ limit: TimeAmount) {
        guard !finished, let channel else { return }
        timer?.cancel()
        timer = channel.eventLoop.scheduleTask(in: limit) {
            // If nobody has confirmed the login, another attempt would only send the next message to a phone.
            let message = "Zeitüberschreitung beim SSH-Handshake mit \(self.endpoint.hostname):\(self.endpoint.port)."
            self.finish(.failure(
                self.waitingSince != nil ? SSHError.loginRequired : self.attempt == nil ? .timeout(message) : .unanswered(message)))
        }
    }

    /// Runs something that may need the user, without a time limit. `limit` applies to what follows.
    private func waitForUser<Value: Sendable>(
        limit: TimeAmount, fulfilling promise: EventLoopPromise<Value>, _ operation: @escaping @Sendable () async throws -> Value
    ) {
        guard !finished else { return promise.fail(SSHError.closed) }
        timer?.cancel()
        question = Task {
            let result: Result<Value, Error>
            do { result = .success(try await operation()) } catch { result = .failure(error) }
            promise.futureResult.eventLoop.execute {
                self.question = nil
                if case .failure(let error) = result { self.finish(.failure(error)) } else { self.startTimer(limit) }
                promise.completeWith(result)
            }
        }
    }

    private func refuse<Value>(_ promise: EventLoopPromise<Value>, _ error: SSHError) {
        finish(.failure(error))
        promise.fail(error)
    }

    // MARK: Channel events

    func channelActive(context: ChannelHandlerContext) {
        startTimer(SSHConnection.handshakeTimeout)
        // NIOSSHHandler does not pass channelInactive on.
        context.channel.closeFuture.whenComplete { _ in
            let message = "Die Verbindung wurde vor dem Abschluss der Anmeldung geschlossen."
            // Servers hang up after too many wrong answers.
            self.finish(.failure(
                self.attempt.map { $0.usesInput ? SSHError.authenticationFailed : .unanswered(message) } ?? .handshake(message)))
        }
        context.fireChannelActive()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is UserAuthSuccessEvent:
            if let attempt, attempt.method == .keyboardInteractive, attempt.usesPassword {
                Self.interactiveLogins.withLockedValue { _ = $0.insert(endpoint.login) }
            }
            passwords[endpoint.login] = typedPassword
            finish(.success(()))
        case let waiting as NIOTSNetworkEvents.WaitingForConnectivity where SSHError.isFinal(waiting.transientError):
            finish(.failure(waiting.transientError))
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        // Such an error only says that the server has hung up, which closeFuture reports.
        if !(error is ChannelError) { finish(.failure(error)) }
        context.close(promise: nil)
    }

    // MARK: Host key

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        waitForUser(limit: SSHConnection.handshakeTimeout, fulfilling: validationCompletePromise) { [verifier, endpoint] in
            try await verifier.verify(HostKey(hostKey), hostname: endpoint.hostname, port: endpoint.port)
        }
    }

    // MARK: Authentication

    func nextAuthenticationType(
        availableMethods: Method, partialSuccess: Bool,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        // A server that goes on without the answer is treated like one that hangs up.
        guard question == nil else { return refuse(nextChallengePromise, .closed) }
        serverReacted()
        if let attempt {
            if partialSuccess {
                // The next step may accept what was refused before this one, for example the key after a code.
                untried = methods.filter { $0 != attempt.method } + [attempt.method]
                hint = nil
            } else if attempt.method == .publicKey {
                hint = "Der Server hat den SSH-Schlüssel abgelehnt."
            } else if attempt.usesInput || (attempt.usesPassword && endpoint.password == nil) {
                untried.insert(attempt.method, at: 0)
                hint = attempt.usesPassword && endpoint.password != nil
                    ? "Der Server hat die Anmeldung abgelehnt. Die Eingabe oder das gespeicherte Passwort ist falsch. Ändern kannst du es in der Host-Liste unter „Bearbeiten“."
                    : "Der Server hat die Eingabe abgelehnt."
                if attempt.usesPassword {
                    // One that has worked before gets a second chance, because a code is more likely to be wrong.
                    if !attempt.usesInput || passwords[endpoint.login] == nil { typedPassword = nil }
                    passwords[endpoint.login] = nil
                }
            }
        } else {
            startTimer(TimeAmount(times.answer))
            // Only asks for the methods. Trying one that the server does not offer would count as a failed login, and the
            // time that a slow server needs once per connection as time that the user has needed.
            if !hasAskedForMethods, methods.first == .keyboardInteractive {
                hasAskedForMethods = true
                return nextChallengePromise.succeed(
                    NIOSSHUserAuthenticationOffer(username: endpoint.username, serviceName: "", offer: .none))
            }
        }
        guard let index = untried.firstIndex(where: { availableMethods.contains($0) }) else {
            return refuse(nextChallengePromise, .authenticationFailed)
        }
        let method = untried.remove(at: index)
        attempt = Attempt(method: method, usesPassword: method == .password)
        let offer = { @Sendable [endpoint] in
            NIOSSHUserAuthenticationOffer(username: endpoint.username, serviceName: "", offer: $0)
        }
        if method == .publicKey, let key = endpoint.privateKey?.key {
            nextChallengePromise.succeed(offer(.privateKey(.init(privateKey: key))))
        } else if method == .keyboardInteractive {
            waitingSince = .now
            nextChallengePromise.succeed(offer(.keyboardInteractive))
        } else if let password = endpoint.password ?? typedPassword {
            nextChallengePromise.succeed(offer(.password(.init(password: password))))
        } else {
            ask([.init(label: "Passwort", echo: false)], passwordIndex: 0, fulfilling: nextChallengePromise) {
                offer(.password(.init(password: $0[0])))
            }
        }
    }

    func respond(to challenge: NIOSSHKeyboardInteractiveChallenge, responsePromise: EventLoopPromise<[String]>) {
        guard question == nil else { return refuse(responsePromise, .closed) }
        // Some servers repeat their text again and again while they wait.
        let told = (challenge.name + "\n" + challenge.instructions).plain
        if challenge.prompts.isEmpty, told.isEmpty || serverText.contains(told) { return responsePromise.succeed([]) }
        serverReacted()
        responsePromise.futureResult.whenSuccess { _ in self.waitingSince = .now }
        addServerText(challenge.name)
        addServerText(challenge.instructions)
        if challenge.prompts.isEmpty, !(challenge.name + challenge.instructions).plain.isEmpty { showServerText() }
        var known: [String?] = [], open: [LoginQuestion.Prompt] = [], passwordIndex: Int?
        for prompt in challenge.prompts {
            let text = ServerPrompt(prompt.text)
            let isPassword = attempt?.usesPassword == false && text.asksForPassword(of: endpoint.username)
            if isPassword { attempt?.usesPassword = true }
            if isPassword, let password = endpoint.password ?? typedPassword {
                addServerText(text.notice)
                known.append(password)
            } else {
                if isPassword { passwordIndex = open.count }
                addServerText(prompt.text)
                known.append(nil)
                open.append(.init(label: text.label, echo: prompt.echo))
            }
        }
        guard !open.isEmpty else { return responsePromise.succeed(known.compactMap(\.self)) }
        ask(open, passwordIndex: passwordIndex, fulfilling: responsePromise) { [known] in
            var inputs = $0[...]
            return known.map { $0 ?? inputs.removeFirst() }
        }
    }

    /// - Parameter passwordIndex: the prompt for the password of the account. It does not need the user next time.
    private func ask<Value: Sendable>(
        _ prompts: [LoginQuestion.Prompt], passwordIndex: Int?, fulfilling promise: EventLoopPromise<Value>,
        _ transform: @escaping @Sendable ([String]) -> Value
    ) {
        let question = LoginQuestion(endpoint: endpoint, hint: hint, text: serverText, prompts: prompts)
        serverText = ""
        hint = nil
        attempt?.usesInput = true
        if passwordIndex == nil || prompts.count > 1 { neededUser = true }
        let inputs = promise.futureResult.eventLoop.makePromise(of: [String].self)
        waitForUser(limit: TimeAmount(times.answer), fulfilling: inputs) { [answers] in try await answers(question) }
        inputs.futureResult.map {
            if let passwordIndex { self.typedPassword = $0[passwordIndex] }
            return transform($0)
        }.cascade(to: promise)
    }

    // MARK: What the server says

    private func addServerText(_ text: String) {
        serverText = "\(serverText)\n\(text.plain)".suffix(2000).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Shows a text without a question, for example the number to confirm in an app, unless the server goes on at once.
    private func showServerText() {
        guard let loop = channel?.eventLoop else { return }
        let text = LoginQuestion(endpoint: endpoint, hint: hint, text: serverText, prompts: [])
        notice = Task { [times, answers] in
            do {
                try await Task.sleep(for: times.text)
                loop.execute { self.neededUser = true }
                _ = try await answers(text)
            } catch {
                // Otherwise the server has gone on.
                if !Task.isCancelled { loop.execute { self.finish(.failure(error)) } }
            }
        }
    }

    /// To be called for everything the server says during keyboard-interactive.
    private func serverReacted() {
        if let waitingSince, .now - waitingSince > times.person { neededUser = true }
        waitingSince = nil
        notice?.cancel()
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
