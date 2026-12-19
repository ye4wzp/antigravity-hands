import Foundation

struct AnyCodable: Codable {
    let value: Any

    init(_ value: Any) {
        self.value = value
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self.value = NSNull()
        } else if let b = try? container.decode(Bool.self) {
            self.value = b
        } else if let i = try? container.decode(Int.self) {
            self.value = i
        } else if let d = try? container.decode(Double.self) {
            self.value = d
        } else if let s = try? container.decode(String.self) {
            self.value = s
        } else if let arr = try? container.decode([AnyCodable].self) {
            self.value = arr.map { $0.value }
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            self.value = dict.mapValues { $0.value }
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case is NSNull:
            try container.encodeNil()
        case let b as Bool:
            try container.encode(b)
        case let i as Int:
            try container.encode(i)
        case let d as Double:
            try container.encode(d)
        case let s as String:
            try container.encode(s)
        case let arr as [Any]:
            try container.encode(arr.map { AnyCodable($0) })
        case let dict as [String: Any]:
            try container.encode(dict.mapValues { AnyCodable($0) })
        default:
            try container.encode(String(describing: value))
        }
    }

    var stringValue: String? { value as? String }
    var boolValue: Bool? { value as? Bool }
    var intValue: Int? {
        if let i = value as? Int { return i }
        if let d = value as? Double, d.isFinite, d >= Double(Int.min), d <= Double(Int.max) {
            return Int(d)
        }
        return nil
    }
    var doubleValue: Double? {
        if let d = value as? Double { return d }
        if let i = value as? Int { return Double(i) }
        return nil
    }
    var stringArrayValue: [String]? {
        (value as? [Any])?.compactMap { $0 as? String }
    }
    var intArrayValue: [Int]? {
        (value as? [Any])?.compactMap { item -> Int? in
            if let i = item as? Int { return i }
            if let d = item as? Double, d.isFinite, d >= Double(Int.min), d <= Double(Int.max) {
                return Int(d)
            }
            return nil
        }
    }
    var dictValue: [String: Any]? { value as? [String: Any] }
}

struct DriverRequest: Decodable {
    let id: String
    let method: String
    let params: [String: AnyCodable]?
}

struct DriverErrorPayload: Encodable {
    let code: String
    let message: String
    let retryable: Bool
}

struct DriverSuccessEnvelope<T: Encodable>: Encodable {
    let id: String
    let ok: Bool = true
    let result: T
}

struct DriverErrorEnvelope: Encodable {
    let id: String
    let ok: Bool = false
    let error: DriverErrorPayload
}

enum DriverError: Error {
    case permissionDenied(String)
    case emergencyStop(String)
    case windowNotFound(String)
    case windowNotVisible(String)
    case elementNotFound(String)
    case secureFieldRefused(String)
    case unsupported(String)
    case internalError(String)

    var payload: DriverErrorPayload {
        switch self {
        case .permissionDenied(let msg):
            return DriverErrorPayload(code: "permission_denied", message: msg, retryable: false)
        case .emergencyStop(let msg):
            return DriverErrorPayload(code: "emergency_stop", message: msg, retryable: false)
        case .windowNotFound(let msg):
            return DriverErrorPayload(code: "window_not_found", message: msg, retryable: true)
        case .windowNotVisible(let msg):
            return DriverErrorPayload(code: "window_not_visible", message: msg, retryable: true)
        case .elementNotFound(let msg):
            return DriverErrorPayload(code: "element_not_found", message: msg, retryable: true)
        case .secureFieldRefused(let msg):
            return DriverErrorPayload(code: "secure_field_refused", message: msg, retryable: false)
        case .unsupported(let msg):
            return DriverErrorPayload(code: "unsupported", message: msg, retryable: false)
        case .internalError(let msg):
            return DriverErrorPayload(code: "internal_error", message: msg, retryable: false)
        }
    }
}

struct RectDTO: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct PointDTO: Codable {
    let x: Double
    let y: Double
}

struct WindowInfoDTO: Encodable {
    let window_id: Int
    let pid: Int
    let app: String
    let title: String
    let bounds: RectDTO
    let is_frontmost: Bool
    let is_minimized: Bool
}

struct ListWindowsResultDTO: Encodable {
    let windows: [WindowInfoDTO]
    let frontmost_app: String?
}

struct FocusAppResultDTO: Encodable {
    let ok: Bool
    let app: String
    let pid: Int
    let window_id: Int?
    let title: String?
    let bounds: RectDTO?
    let unminimized: Bool
    let relaunched: Bool
    let is_frontmost: Bool
    let detail: String
}

struct AxNodeDTO: Encodable {
    let ref: String
    let role: String
    let label: String
    let value: String?
    let enabled: Bool
    let focused: Bool
    let is_secure: Bool
    let bounds: RectDTO
    let actions: [String]
    let path: [Int]
}

struct AxSnapshotResultDTO: Encodable {
    let app: String
    let pid: Int
    let window_id: Int?
    let window_title: String
    let window_bounds: RectDTO?
    let nodes: [AxNodeDTO]
    let truncated: Bool
}

struct AnnotatedMarkDTO: Encodable {
    let ref: String
    let index: Int
    let source: String // "ax" or "ocr"
    let role: String
    let label: String
    let bounds: RectDTO
    let center: PointDTO
}

struct ScreenshotResultDTO: Encodable {
    let mime_type: String
    let data_base64: String
    let width: Int
    let height: Int
    let logical_bounds: RectDTO
    let scale_x: Double
    let scale_y: Double
    let app: String?
    let window_id: Int?
    let marks: [AnnotatedMarkDTO]?
    let capture_backend: String?
    let sck_timed_out: Bool?
    let sck_circuit_open: Bool?
}

struct OcrLineDTO: Encodable {
    let text: String
    let confidence: Double
    let bounds: RectDTO
    let center: PointDTO
}

struct OcrResultDTO: Encodable {
    let app: String?
    let window_id: Int?
    let lines: [OcrLineDTO]
    let capture_backend: String?
    let sck_timed_out: Bool?
    let sck_circuit_open: Bool?
}

struct FocusStateDTO: Encodable {
    let pid: Int?
    let app: String?
    let window_id: Int?
    let cursor: PointDTO?
}

struct PermissionsDTO: Encodable {
    let accessibility: Bool
    let screen_recording: Bool
}

struct HealthDTO: Encodable {
    let driver: String
    let version: String
    let os: String
    let arch: String
    let os_version: String
    let permissions: PermissionsDTO
    let capabilities: [String]
    let emergency_stopped: Bool
    let rss_mb: Double?
    let sck_circuit_open: Bool?
}

struct SimpleOKDTO: Encodable {
    let ok: Bool
    let detail: String?
    let delivery: String?

    init(ok: Bool, detail: String? = nil, delivery: String? = nil) {
        self.ok = ok
        self.detail = detail
        self.delivery = delivery
    }
}
