import Foundation
import NIOCore
import NIOFoundationCompat
import NIOSSH

public struct RemoteFile: Identifiable, Hashable, Sendable {
    public var name: String
    public var path: String
    /// Also true for links to directories.
    public var isDirectory: Bool
    public var isSymlink: Bool
    public var size: UInt64
    public var modified: Date?
    public var permissions: UInt32

    public var id: String { path }
}

public enum SFTPError: LocalizedError, Equatable {
    case status(UInt32, String)
    case protocolViolation
    case closed

    public var errorDescription: String? {
        switch self {
        case .status(2, _): "Datei oder Verzeichnis nicht gefunden."
        case .status(3, _): "Zugriff verweigert."
        case .status(_, let message): message.isEmpty ? "Der Server meldet einen SFTP-Fehler." : "SFTP-Fehler: \(message)"
        case .protocolViolation: "Unerwartete SFTP-Antwort des Servers."
        case .closed: "Die SFTP-Verbindung wurde geschlossen."
        }
    }
}

/// SFTP version 3 (draft-ietf-secsh-filexfer-02), the version OpenSSH implements.
public final class SFTPClient: Sendable {
    /// Every server has to accept 32 KiB per request.
    private static let chunkSize = 32 * 1024
    private static let parallelRequests = 16

    private enum Op {
        static let open: UInt8 = 3, close: UInt8 = 4, read: UInt8 = 5, write: UInt8 = 6
        static let opendir: UInt8 = 11, readdir: UInt8 = 12, remove: UInt8 = 13, mkdir: UInt8 = 14
        static let rmdir: UInt8 = 15, realpath: UInt8 = 16, stat: UInt8 = 17, rename: UInt8 = 18
    }

    private enum OpenFlags {
        static let read: UInt32 = 0x01
        static let writeNew: UInt32 = 0x02 | 0x08 | 0x10  // write, create, truncate
    }

    private static let endOfFile: UInt32 = 1

    private let channel: Channel
    private let handler: SFTPHandler

    init(channel: Channel, handler: SFTPHandler) {
        self.channel = channel
        self.handler = handler
    }

    func start() async throws { try await handler.handshake(on: channel) }

    public func close() { channel.close(promise: nil) }

    // MARK: Operations

    /// Absolute path; "." is the home directory.
    public func realPath(_ path: String) async throws -> String {
        var reply = try await request(Op.realpath, expecting: .name) { $0.writeText(path) }
        guard reply.readInteger(as: UInt32.self) == 1, let name = reply.readText() else {
            throw SFTPError.protocolViolation
        }
        return name
    }

    public func list(_ path: String) async throws -> [RemoteFile] {
        let handle = try await handle(Op.opendir) { $0.writeText(path) }
        var files: [RemoteFile] = []
        do {
            while true {
                var reply = try await request(Op.readdir, expecting: .name) { $0.writeBlob(handle) }
                guard let count = reply.readInteger(as: UInt32.self) else { throw SFTPError.protocolViolation }
                for _ in 0..<count {
                    guard let name = reply.readText(), reply.readBlob() != nil, let a = reply.readAttributes() else {
                        throw SFTPError.protocolViolation
                    }
                    if name == "." || name == ".." { continue }
                    files.append(a.file(name: name, path: RemotePath.join(path, name)))
                }
            }
        } catch SFTPError.status(Self.endOfFile, _) {
            await closeHandle(handle)
        } catch {
            await closeHandle(handle)
            throw error
        }

        // Links are listed as links; whether they can be entered depends on their target.
        try await withThrowingTaskGroup(of: (Int, Attributes?).self) { group in
            for index in files.indices where files[index].isSymlink {
                let path = files[index].path
                group.addTask { (index, try? await self.attributes(path)) }
            }
            for try await (index, target) in group {
                guard let target else { continue }
                files[index].isDirectory = target.isDirectory
                files[index].size = target.size ?? 0
            }
        }
        return files
    }

    public func stat(_ path: String) async throws -> RemoteFile {
        try await attributes(path).file(name: RemotePath.name(path), path: path)
    }

    public func makeDirectory(_ path: String) async throws {
        try await command(Op.mkdir) {
            $0.writeText(path)
            $0.writeInteger(UInt32(0))  // no attributes
        }
    }

    public func rename(_ path: String, to newPath: String) async throws {
        try await command(Op.rename) {
            $0.writeText(path)
            $0.writeText(newPath)
        }
    }

    /// Directories must be empty.
    public func remove(_ file: RemoteFile) async throws {
        let isRealDirectory = file.isDirectory && !file.isSymlink
        try await command(isRealDirectory ? Op.rmdir : Op.remove) { $0.writeText(file.path) }
    }

    /// Reports progress as bytes transferred so far.
    public func download(
        _ path: String, to destination: URL, progress: @escaping @Sendable (UInt64) -> Void = { _ in }
    ) async throws {
        let handle = try await handle(Op.open) {
            $0.writeText(path)
            $0.writeInteger(OpenFlags.read)
            $0.writeInteger(UInt32(0))
        }
        do {
            FileManager.default.createFile(atPath: destination.path, contents: nil)
            let output = try FileHandle(forWritingTo: destination)
            defer { try? output.close() }
            var done: UInt64 = 0

            // Requests run in parallel up to the size known at the start; a high latency would
            // otherwise dominate the transfer time.
            let size = try await attributes(path).size ?? 0
            try await inParallel(size: size) { offset, length in
                try await self.readFully(handle, offset: offset, length: length)
            } each: { offset, data in
                try output.seek(toOffset: offset)
                try output.write(contentsOf: data)
                done += UInt64(data.count)
                progress(done)
            }
            // Files that report no size (/proc) or have grown in the meantime.
            while done >= size {
                let data = try await readFully(handle, offset: done, length: Self.chunkSize)
                if data.isEmpty { break }
                try output.seek(toOffset: done)
                try output.write(contentsOf: data)
                done += UInt64(data.count)
                progress(done)
            }
            await closeHandle(handle)
        } catch {
            await closeHandle(handle)
            try? FileManager.default.removeItem(at: destination)
            throw error
        }
    }

    public func upload(
        _ source: URL, to path: String, progress: @escaping @Sendable (UInt64) -> Void = { _ in }
    ) async throws {
        let data = try Data(contentsOf: source, options: .alwaysMapped)
        let handle = try await handle(Op.open) {
            $0.writeText(path)
            $0.writeInteger(OpenFlags.writeNew)
            $0.writeInteger(UInt32(0))
        }
        do {
            var done: UInt64 = 0
            try await inParallel(size: UInt64(data.count)) { offset, length in
                let start = data.startIndex + Int(offset)
                try await self.command(Op.write) {
                    $0.writeBlob(handle)
                    $0.writeInteger(offset)
                    $0.writeBlob(ByteBuffer(data: data[start..<start + length]))
                }
                return length
            } each: { _, length in
                done += UInt64(length)
                progress(done)
            }
            // The server may report a full disk only now.
            try await command(Op.close) { $0.writeBlob(handle) }
        } catch {
            await closeHandle(handle)
            throw error
        }
    }

    // MARK: Requests

    private func inParallel<T: Sendable>(
        size: UInt64, _ operation: @escaping @Sendable (UInt64, Int) async throws -> T,
        each: (UInt64, T) throws -> Void
    ) async throws {
        try await withThrowingTaskGroup(of: (UInt64, T).self) { group in
            var next: UInt64 = 0
            func addTask() {
                guard next < size else { return }
                let offset = next
                let length = Int(min(UInt64(Self.chunkSize), size - offset))
                next += UInt64(length)
                group.addTask { (offset, try await operation(offset, length)) }
            }
            for _ in 0..<Self.parallelRequests { addTask() }
            while let (offset, value) = try await group.next() {
                try each(offset, value)
                addTask()
            }
        }
    }

    /// Servers may return less than requested; an empty or short result means end of file.
    private func readFully(_ handle: ByteBuffer, offset: UInt64, length: Int) async throws -> Data {
        var result = Data()
        while result.count < length {
            let position = offset + UInt64(result.count), missing = UInt32(length - result.count)
            do {
                var reply = try await request(Op.read, expecting: .data) {
                    $0.writeBlob(handle)
                    $0.writeInteger(position)
                    $0.writeInteger(missing)
                }
                guard let chunk = reply.readBlob(), chunk.readableBytes > 0, chunk.readableBytes <= Int(missing) else {
                    throw SFTPError.protocolViolation
                }
                result.append(Data(buffer: chunk))
            } catch SFTPError.status(Self.endOfFile, _) {
                break
            }
        }
        return result
    }

    private func attributes(_ path: String) async throws -> Attributes {
        var reply = try await request(Op.stat, expecting: .attributes) { $0.writeText(path) }
        guard let attributes = reply.readAttributes() else { throw SFTPError.protocolViolation }
        return attributes
    }

    private func handle(_ op: UInt8, _ body: (inout ByteBuffer) -> Void) async throws -> ByteBuffer {
        var reply = try await request(op, expecting: .handle, body)
        guard let handle = reply.readBlob() else { throw SFTPError.protocolViolation }
        return handle
    }

    private func closeHandle(_ handle: ByteBuffer) async {
        // Also runs after a cancellation, so it must not inherit the cancelled task.
        await Task { try? await self.command(Op.close) { $0.writeBlob(handle) } }.value
    }

    private func command(_ op: UInt8, _ body: (inout ByteBuffer) -> Void) async throws {
        _ = try await request(op, expecting: .status, body)
    }

    private func request(
        _ op: UInt8, expecting type: SFTPHandler.ReplyType, _ body: (inout ByteBuffer) -> Void
    ) async throws -> ByteBuffer {
        try Task.checkCancellation()
        var payload = ByteBuffer()
        body(&payload)
        var reply = try await handler.request(op, payload: payload, on: channel)
        if reply.type == SFTPHandler.ReplyType.status.rawValue {
            guard let code = reply.payload.readInteger(as: UInt32.self) else { throw SFTPError.protocolViolation }
            if code != 0 { throw SFTPError.status(code, reply.payload.readText() ?? "") }
            guard type == .status else { throw SFTPError.protocolViolation }
        } else if reply.type != type.rawValue {
            throw SFTPError.protocolViolation
        }
        return reply.payload
    }
}

/// Packet framing and matching of replies to requests. Confined to the channel's event loop.
final class SFTPHandler: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = SSHChannelData

    enum ReplyType: UInt8 {
        case status = 101, handle = 102, data = 103, name = 104, attributes = 105
    }

    struct Reply: Sendable {
        var type: UInt8
        var payload: ByteBuffer
    }

    private static let initOp: UInt8 = 1, versionReply: UInt8 = 2
    /// OpenSSH sends at most 256 KiB; the limit protects against endless allocations.
    private static let maximumPacketSize = 4 * 1024 * 1024

    private var received = ByteBuffer()
    private var version: EventLoopPromise<Void>?
    private var pending: [UInt32: EventLoopPromise<Reply>] = [:]
    private var nextID: UInt32 = 0

    func handshake(on channel: Channel) async throws {
        try await channel.eventLoop.flatSubmit {
            let promise = channel.eventLoop.makePromise(of: Void.self)
            guard channel.isActive else {
                promise.fail(SFTPError.closed)
                return promise.futureResult
            }
            self.version = promise
            var packet = ByteBuffer()
            packet.writeInteger(UInt32(5))
            packet.writeInteger(Self.initOp)
            packet.writeInteger(UInt32(3))
            channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(packet)), promise: nil)
            return promise.futureResult
        }.get()
    }

    func request(_ op: UInt8, payload: ByteBuffer, on channel: Channel) async throws -> Reply {
        try await channel.eventLoop.flatSubmit {
            let promise = channel.eventLoop.makePromise(of: Reply.self)
            guard channel.isActive else {
                promise.fail(SFTPError.closed)
                return promise.futureResult
            }
            let id = self.nextID
            self.nextID &+= 1
            self.pending[id] = promise
            var packet = ByteBuffer()
            packet.reserveCapacity(payload.readableBytes + 9)
            packet.writeInteger(UInt32(payload.readableBytes + 5))
            packet.writeInteger(op)
            packet.writeInteger(id)
            packet.writeImmutableBuffer(payload)
            channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(packet)), promise: nil)
            return promise.futureResult
        }.get()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard message.type == .channel, case .byteBuffer(let buffer) = message.data else { return }
        received.writeImmutableBuffer(buffer)
        while let length = received.getInteger(at: received.readerIndex, as: UInt32.self) {
            guard (1...Self.maximumPacketSize).contains(Int(length)) else {
                context.close(promise: nil)
                return
            }
            guard received.readableBytes >= 4 + Int(length) else { break }
            received.moveReaderIndex(forwardBy: 4)
            var packet = received.readSlice(length: Int(length))!
            let type = packet.readInteger(as: UInt8.self)!
            if type == Self.versionReply {
                version?.succeed(())
                version = nil
            } else if let id = packet.readInteger(as: UInt32.self) {
                pending.removeValue(forKey: id)?.succeed(Reply(type: type, payload: packet))
            }
        }
        received.discardReadBytes()
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) { context.close(promise: nil) }

    func channelInactive(context: ChannelHandlerContext) {
        version?.fail(SFTPError.closed)
        version = nil
        for promise in pending.values { promise.fail(SFTPError.closed) }
        pending = [:]
        context.fireChannelInactive()
    }
}

// MARK: - Wire format

private struct Attributes: Sendable {
    var size: UInt64?
    var permissions: UInt32 = 0
    var modified: Date?

    private var type: UInt32 { permissions & 0o170000 }
    var isDirectory: Bool { type == 0o040000 }
    var isSymlink: Bool { type == 0o120000 }

    func file(name: String, path: String) -> RemoteFile {
        RemoteFile(
            name: name, path: path, isDirectory: isDirectory, isSymlink: isSymlink, size: size ?? 0,
            modified: modified, permissions: permissions & 0o7777)
    }
}

extension ByteBuffer {
    fileprivate mutating func writeText(_ value: String) {
        writeInteger(UInt32(value.utf8.count))
        writeString(value)
    }

    fileprivate mutating func writeBlob(_ value: ByteBuffer) {
        writeInteger(UInt32(value.readableBytes))
        writeImmutableBuffer(value)
    }

    fileprivate mutating func readBlob() -> ByteBuffer? {
        guard let length = readInteger(as: UInt32.self) else { return nil }
        return readSlice(length: Int(length))
    }

    fileprivate mutating func readText() -> String? { readBlob().map { String(buffer: $0) } }

    fileprivate mutating func readAttributes() -> Attributes? {
        guard let flags = readInteger(as: UInt32.self) else { return nil }
        var result = Attributes()
        if flags & 0x1 != 0 {
            guard let size = readInteger(as: UInt64.self) else { return nil }
            result.size = size
        }
        if flags & 0x2 != 0 {
            guard readInteger(as: UInt64.self) != nil else { return nil }  // uid, gid
        }
        if flags & 0x4 != 0 {
            guard let permissions = readInteger(as: UInt32.self) else { return nil }
            result.permissions = permissions
        }
        if flags & 0x8 != 0 {
            guard readInteger(as: UInt32.self) != nil, let modified = readInteger(as: UInt32.self) else { return nil }
            result.modified = Date(timeIntervalSince1970: TimeInterval(modified))
        }
        if flags & 0x8000_0000 != 0 {
            guard let count = readInteger(as: UInt32.self) else { return nil }
            for _ in 0..<count {
                guard readBlob() != nil, readBlob() != nil else { return nil }
            }
        }
        return result
    }
}

/// POSIX paths of the server.
public enum RemotePath {
    public static func join(_ directory: String, _ name: String) -> String {
        directory.hasSuffix("/") ? directory + name : directory + "/" + name
    }

    public static func name(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? "/"
    }

    public static func parent(_ path: String) -> String {
        let parts = path.split(separator: "/").dropLast()
        return "/" + parts.joined(separator: "/")
    }

    /// Resolves user input: absolute, relative to `directory`, or starting with "~".
    public static func resolve(_ input: String, in directory: String, home: String) -> String {
        let text = input.trimmingCharacters(in: .whitespaces)
        if text.isEmpty { return directory }
        if text == "~" { return home }
        if text.hasPrefix("~/") { return join(home, String(text.dropFirst(2))) }
        return text.hasPrefix("/") ? text : join(directory, text)
    }
}
