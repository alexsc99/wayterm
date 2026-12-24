import Foundation
import NIOCore
import NIOSSH
import Network

public enum SSHError: LocalizedError, Equatable {
    case unreachable(String)
    case timeout(String)
    case hostKeyRejected
    case hostKeyChanged(host: String, expected: String, received: String)
    case authenticationFailed
    case noCommonAlgorithm
    case handshake(String)
    /// The server has not answered a login. Perhaps nobody has confirmed it in an app, perhaps the network is to blame.
    case unanswered(String)
    /// The login needs the user, but may not ask them, or nobody has confirmed it in time.
    case loginRequired
    indirect case jumpHost(String, SSHError)
    case jumpHostMissing(String)
    case jumpHostLoop
    case missingKey
    case channel(String)
    /// The connection works, but the server allows no other session in it.
    case noChannel
    case closed

    public var errorDescription: String? {
        switch self {
        case .unreachable(let message), .timeout(let message), .handshake(let message), .unanswered(let message),
            .channel(let message): message
        case .hostKeyRejected: "Host-Schlüssel wurde nicht bestätigt."
        case .hostKeyChanged(let host, let expected, let received):
            "Der Host-Schlüssel von \(host) hat sich geändert. Die Verbindung wurde aus Sicherheitsgründen abgelehnt.\n\nErwartet: \(expected)\nErhalten: \(received)\n\nDas kann auf einen Angriff oder eine Serveränderung hinweisen. Prüfe den Schlüssel unabhängig und entferne den alten Eintrag gegebenenfalls unter Einstellungen → Bekannte Hosts."
        case .authenticationFailed:
            "Authentifizierung fehlgeschlagen: Der Server hat die Anmeldedaten abgelehnt. Bitte überprüfe Passwort, Benutzername oder SSH-Key."
        case .noCommonAlgorithm:
            "Der Server bietet kein gemeinsames Verfahren an. Wayterm für iOS benötigt AES-GCM und einen ECDH-Schlüsselaustausch (OpenSSH ab Version 6.5)."
        case .loginRequired:
            "Für die Anmeldung wirst du gebraucht, zum Beispiel um einen Code einzugeben oder sie in einer App zu bestätigen."
        case .jumpHost(let name, let error): "Jump-Host „\(name)“: \(error.localizedDescription)"
        case .jumpHostMissing(let name):
            "Jump-Host nicht gefunden: „\(name)“ verweist auf einen Host, der nicht mehr gespeichert ist."
        case .jumpHostLoop: "Jump-Host-Schleife erkannt oder zu viele verschachtelte Jump-Hosts (maximal 5)."
        case .missingKey: "Für diesen Host ist kein SSH-Schlüssel ausgewählt."
        case .noChannel: "Der Server hat keinen Kanal geöffnet."
        case .closed: "Die SSH-Verbindung wurde geschlossen."
        }
    }

    /// Translates transport and protocol errors; errors that already have a user text pass through.
    static func wrap(_ error: Error, host: String, port: Int) -> Error {
        if error is SSHError || error is CancellationError || error is PrivateKeyError { return error }
        if let error = error as? NWError { return from(error, host: host, port: port) }
        if let error = error as? ChannelError, case .connectTimeout = error {
            return SSHError.timeout("Zeitüberschreitung: \(host):\(port) war nicht erreichbar.")
        }
        if let error = error as? NIOSSHError {
            if error.type == .keyExchangeNegotiationFailure { return SSHError.noCommonAlgorithm }
            return SSHError.handshake("SSH-Fehler: \(error)")
        }
        if (error as? LocalizedError)?.errorDescription != nil { return error }
        return SSHError.handshake("SSH-Fehler: \(error)")
    }

    static func from(_ error: NWError, host: String, port: Int) -> SSHError {
        switch error {
        case .dns: return .unreachable("Host \(host) wurde nicht gefunden (DNS).")
        case .posix(.ECONNREFUSED): return .unreachable("Verbindung zu \(host):\(port) wurde abgelehnt.")
        case .posix(.EHOSTUNREACH), .posix(.EHOSTDOWN), .posix(.ENETUNREACH), .posix(.ENETDOWN):
            return .unreachable("\(host):\(port) ist nicht erreichbar.")
        case .posix(.ETIMEDOUT): return .timeout("Zeitüberschreitung bei der Verbindung zu \(host):\(port).")
        case .posix(.ECONNRESET), .posix(.ENOTCONN), .posix(.ECONNABORTED): return .closed
        default: return .unreachable("Verbindung zu \(host):\(port) fehlgeschlagen: \(error.localizedDescription)")
        }
    }

    /// Errors of a waiting connection that will not resolve themselves; everything else (no
    /// network yet, local network permission still open) keeps waiting until the timeout.
    static func isFinal(_ error: NWError) -> Bool {
        switch error {
        case .dns, .posix(.ECONNREFUSED): true
        default: false
        }
    }
}
