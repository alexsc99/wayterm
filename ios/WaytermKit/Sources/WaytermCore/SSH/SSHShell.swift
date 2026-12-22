import Foundation
import NIOConcurrencyHelpers
import NIOCore
import NIOFoundationCompat
import NIOSSH

/// An interactive shell with a PTY.
public final class SSHShell: Sendable {
    private let channel: Channel
    private let handler: ShellOutput

    init(channel: Channel, output: ShellOutput) {
        self.channel = channel
        handler = output
    }

    /// Terminal output; ends when the shell or the connection closes. Report every chunk with
    /// `consumed(_:)`, otherwise the server is throttled. Supports a single consumer.
    public var output: AsyncStream<Data> { handler.stream }

    /// Set once the remote shell has exited by itself; nil after a connection loss.
    public var exitStatus: Int? { handler.exitStatus.withLockedValue { $0 } }

    public func consumed(_ count: Int) {
        channel.eventLoop.execute { self.handler.consumed(count) }
    }

    public func write(_ data: Data) {
        let message = SSHChannelData(type: .channel, data: .byteBuffer(ByteBuffer(data: data)))
        channel.writeAndFlush(message, promise: nil)
    }

    public func resize(columns: Int, rows: Int) {
        guard columns > 0, rows > 0 else { return }
        let request = SSHChannelRequestEvent.WindowChangeRequest(
            terminalCharacterWidth: columns, terminalRowHeight: rows, terminalPixelWidth: 0, terminalPixelHeight: 0)
        channel.triggerUserOutboundEvent(request, promise: nil)
    }

    public func close() { channel.close(promise: nil) }
}

/// Passes output on and stops reading while too much of it is unprocessed, so that a flood of
/// output (`yes`, `cat` of a large file) neither fills the memory nor delays Ctrl-C.
/// Confined to the channel's event loop.
final class ShellOutput: ChannelDuplexHandler, @unchecked Sendable {
    typealias InboundIn = SSHChannelData
    typealias OutboundIn = SSHChannelData

    private static let highWaterMark = 256 * 1024

    let stream: AsyncStream<Data>
    let exitStatus = NIOLockedValueBox<Int?>(nil)
    private let continuation: AsyncStream<Data>.Continuation
    private var unprocessed = 0
    private var heldRead: ChannelHandlerContext?

    init() {
        (stream, continuation) = AsyncStream.makeStream()
    }

    func consumed(_ count: Int) {
        unprocessed -= count
        guard unprocessed < Self.highWaterMark, let context = heldRead else { return }
        heldRead = nil
        context.read()
    }

    func read(context: ChannelHandlerContext) {
        if unprocessed < Self.highWaterMark { context.read() } else { heldRead = context }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        guard case .byteBuffer(let buffer) = unwrapInboundIn(data).data, buffer.readableBytes > 0 else { return }
        unprocessed += buffer.readableBytes
        continuation.yield(Data(buffer: buffer))
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case let status as SSHChannelRequestEvent.ExitStatus:
            exitStatus.withLockedValue { $0 = status.exitStatus }
        case is SSHChannelRequestEvent.ExitSignal:
            exitStatus.withLockedValue { $0 = -1 }
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) { context.close(promise: nil) }

    func handlerRemoved(context: ChannelHandlerContext) {
        heldRead = nil
        continuation.finish()
    }

    func channelInactive(context: ChannelHandlerContext) {
        heldRead = nil
        continuation.finish()
        context.fireChannelInactive()
    }
}
