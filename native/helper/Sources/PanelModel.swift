import Foundation

// The two panels of `se-agree` (ARCHITECTURE §12.1 validation, §12.3 text), as data: what the agent sent, validated;
// every string to show, sanitised; the state of the controls and the decision it gives. AppKit is in PanelView.swift
// (shared by the live panel and `panel-snapshot`), so what is reviewed is what is shown. Panel JSON keys are exactly
// the types.ts field names (ApprovalPanel, TokenPanel); the decision is types.ts PanelDecision.

/// Approval panel dropdown items (types.ts ApprovalDuration), in display order.
enum ApprovalDuration: String, CaseIterable, Sendable {
    case once
    case minutes15 = "minutes:15"
    case minutes60 = "minutes:60"
    case minutes240 = "minutes:240"
    case untilLock = "until-lock"
    case custom

    var title: String {
        switch self {
        case .once: return "Once"
        case .minutes15: return "15 minutes"
        case .minutes60: return "1 hour"
        case .minutes240: return "4 hours"
        case .untilLock: return "Until the screen locks"
        case .custom: return "Custom\u{2026}"
        }
    }

    var presetMinutes: Int? {
        switch self {
        case .minutes15: return 15
        case .minutes60: return 60
        case .minutes240: return 240
        default: return nil
        }
    }
}

/// Token panel dropdown items (types.ts TokenDurationOption), in display order. No Once.
enum TokenDurationOption: String, CaseIterable, Sendable {
    case minutes15 = "minutes:15"
    case minutes60 = "minutes:60"
    case minutes240 = "minutes:240"
    case session
    case custom

    var title: String {
        switch self {
        case .minutes15: return "15 minutes"
        case .minutes60: return "1 hour"
        case .minutes240: return "4 hours"
        case .session: return "Until this session exits"
        case .custom: return "Custom\u{2026}"
        }
    }

    var presetMinutes: Int? {
        switch self {
        case .minutes15: return 15
        case .minutes60: return 60
        case .minutes240: return 240
        default: return nil
        }
    }
}

/// The unit pop-up next to Custom…'s number field: minutes and hours (approval), plus days (token).
enum CustomUnit: String, CaseIterable, Sendable {
    case minutes, hours, days

    var minutes: Int {
        switch self {
        case .minutes: return 1
        case .hours: return 60
        case .days: return 1440
        }
    }
}

enum PanelLimits {
    /// types.ts MAX_GRANT_MINUTES (12 hours): the approval panel's maxMinutes, exactly.
    static let approvalMaxMinutes = 720
    /// types.ts MAX_TOKEN_MINUTES (30 days): the token panel's maxMinutes, exactly.
    static let tokenMaxMinutes = 43_200
    static let maxNames = 256
    static let maxChain = 32
    static let maxPid = 99_999
    /// Names listed before "and N more" (approval panel).
    static let shownNames = 8
    /// Checkboxes shown before the list scrolls (token panel).
    static let visibleCheckboxes = 8
    /// Custom…'s number field: at most this many digits.
    static let customDigits = 6
}

// MARK: - Requests (decoding: presence and types)

struct ChainItemRequest: Decodable {
    let name: String
    let pid: Int
    let agent: Bool
    let root: Bool
}

private extension KeyedDecodingContainer {
    /// A key that must be present and may be null (`project`, `env`, `agent`, `rootPath`, `label`).
    func decodeNullable(_ key: Key) throws -> String? {
        guard contains(key) else {
            throw DecodingError.keyNotFound(key, .init(codingPath: codingPath, debugDescription: "required"))
        }
        return try decodeNil(forKey: key) ? nil : decode(String.self, forKey: key)
    }

    /// An optional key; null counts as absent (`detail`, `whyUnverified`, `customMinutes`).
    func decodeOptional<T: Decodable>(_ type: T.Type, _ key: Key) throws -> T? {
        guard contains(key), try !decodeNil(forKey: key) else { return nil }
        return try decode(T.self, forKey: key)
    }
}

/// types.ts ApprovalPanel as sent: every field present (`detail`, `whyUnverified` optional).
struct ApprovalPanelRequest: Decodable {
    let op: String
    let title: String
    let project: String?
    let env: String?
    let names: [String]
    let missing: [String]
    let command: String
    let cwd: String
    let detail: String?
    let chain: [ChainItemRequest]
    let verified: Bool
    let whyUnverified: String?
    let agent: String?
    let durations: [String]
    let maxMinutes: Int

    enum CodingKeys: String, CodingKey {
        case op, title, project, env, names, missing, command, cwd, detail, chain, verified, whyUnverified, agent
        case durations, maxMinutes
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        op = try c.decode(String.self, forKey: .op)
        title = try c.decode(String.self, forKey: .title)
        project = try c.decodeNullable(.project)
        env = try c.decodeNullable(.env)
        names = try c.decode([String].self, forKey: .names)
        missing = try c.decode([String].self, forKey: .missing)
        command = try c.decode(String.self, forKey: .command)
        cwd = try c.decode(String.self, forKey: .cwd)
        detail = try c.decodeOptional(String.self, .detail)
        chain = try c.decode([ChainItemRequest].self, forKey: .chain)
        verified = try c.decode(Bool.self, forKey: .verified)
        whyUnverified = try c.decodeOptional(String.self, .whyUnverified)
        agent = try c.decodeNullable(.agent)
        durations = try c.decode([String].self, forKey: .durations)
        maxMinutes = try c.decode(Int.self, forKey: .maxMinutes)
    }
}

/// types.ts TokenPanel as sent: every field present (`customMinutes` optional).
struct TokenPanelRequest: Decodable {
    let project: String
    let env: String
    let names: [String]
    let cwd: String
    let chain: [ChainItemRequest]
    let root: ChainItemRequest
    let rootPath: String?
    let agent: String?
    let label: String?
    let durations: [String]
    let preselect: String
    let customMinutes: Int?
    let maxMinutes: Int

    enum CodingKeys: String, CodingKey {
        case project, env, names, cwd, chain, root, rootPath, agent, label, durations, preselect, customMinutes, maxMinutes
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        project = try c.decode(String.self, forKey: .project)
        env = try c.decode(String.self, forKey: .env)
        names = try c.decode([String].self, forKey: .names)
        cwd = try c.decode(String.self, forKey: .cwd)
        chain = try c.decode([ChainItemRequest].self, forKey: .chain)
        root = try c.decode(ChainItemRequest.self, forKey: .root)
        rootPath = try c.decodeNullable(.rootPath)
        agent = try c.decodeNullable(.agent)
        label = try c.decodeNullable(.label)
        durations = try c.decode([String].self, forKey: .durations)
        preselect = try c.decode(String.self, forKey: .preselect)
        customMinutes = try c.decodeOptional(Int.self, .customMinutes)
        maxMinutes = try c.decode(Int.self, forKey: .maxMinutes)
    }
}

/// `panel`: `kind` picks the shape.
enum PanelRequest: Decodable {
    case approval(ApprovalPanelRequest)
    case token(TokenPanelRequest)

    private enum KindKey: String, CodingKey { case kind }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: KindKey.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "approval": self = .approval(try ApprovalPanelRequest(from: decoder))
        case "token": self = .token(try TokenPanelRequest(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "approval or token")
        }
    }
}

// MARK: - Validated models

/// One element of a displayed chain (types.ts ChainItem), sanitised.
struct ChainEntry: Equatable, Sendable {
    let name: String
    let pid: Int
    let agent: Bool
    let root: Bool

    /// chainText's item: ` (pid)` after agent and root items.
    var shown: String { agent || root ? "\(name) (\(pid))" : name }
    var label: String { "\(name) (\(pid))" }
}

struct ApprovalModel {
    let op: String
    let title: String
    let project: String?
    let env: String?
    let names: [String]
    let missing: [String]
    let command: String
    let cwd: String
    let detail: String?
    let chain: [ChainEntry]
    let verified: Bool
    let whyUnverified: String?
    let agent: String?
    /// What the pop-up offers, in display order: `[]` (Deny / Approve only) when the requester is unverified or an
    /// agent, whatever was sent (least privilege; helper.ts sends none then either).
    let durations: [ApprovalDuration]
    let maxMinutes: Int
}

struct TokenModel {
    let project: String
    let env: String
    /// Sanitised for display; `wireNames` (same order) are the strings sent, which the decision returns.
    let names: [String]
    let wireNames: [String]
    let cwd: String
    let chain: [ChainEntry]
    let root: ChainEntry
    let rootPath: String?
    let agent: String?
    let label: String?
    let preselect: TokenDurationOption
    let customMinutes: Int?
    let maxMinutes: Int
}

enum PanelModel {
    case approval(ApprovalModel)
    case token(TokenModel)

    init(validating request: PanelRequest) throws {
        switch request {
        case .approval(let r): self = .approval(try PanelModel.approval(r))
        case .token(let r): self = .token(try PanelModel.token(r))
        }
    }

    // Display limits in Characters (the panel cuts with an ellipsis; the wire limits are checked first).
    private static func shown(_ s: String, _ max: Int) -> String { DisplayText.sanitize(s, maxCharacters: max) }

    /// A process or agent name in the chain line: " ← " is the separator, so an arrow inside a name could make the
    /// chain read differently; it is replaced like any other unsafe character.
    private static func chainName(_ s: String) -> String {
        shown(s, 40).replacingOccurrences(of: "\u{2190}", with: "\u{FFFD}")
    }

    private static func nullable(_ s: String?, field: String, max: Int) throws -> String? {
        guard let s else { return nil }
        return try Field.text(s, field: field, max: max, allowEmpty: false)
    }

    private static func list(_ xs: [String], field: String, min: Int) throws {
        guard xs.count >= min, xs.count <= PanelLimits.maxNames else {
            throw HelperError(.badRequest, "`\(field)` must have \(min) to \(PanelLimits.maxNames) items")
        }
        for (i, x) in xs.enumerated() { _ = try Field.text(x, field: "\(field)[\(i)]", max: 1024, allowEmpty: false) }
    }

    private static func chainItem(_ c: ChainItemRequest, field: String) throws -> ChainEntry {
        _ = try Field.text(c.name, field: "\(field).name", max: 256, allowEmpty: false)
        guard c.pid >= 1, c.pid <= PanelLimits.maxPid else {
            throw HelperError(.badRequest, "`\(field).pid` must be between 1 and \(PanelLimits.maxPid)")
        }
        return ChainEntry(name: chainName(c.name), pid: c.pid, agent: c.agent, root: c.root)
    }

    private static func chain(_ xs: [ChainItemRequest], min: Int) throws -> [ChainEntry] {
        guard xs.count >= min, xs.count <= PanelLimits.maxChain else {
            throw HelperError(.badRequest, "`panel.chain` must have \(min) to \(PanelLimits.maxChain) items")
        }
        return try xs.enumerated().map { try chainItem($1, field: "panel.chain[\($0)]") }
    }

    private static func approval(_ r: ApprovalPanelRequest) throws -> ApprovalModel {
        _ = try Field.text(r.op, field: "panel.op", max: 64, allowEmpty: false)
        _ = try Field.text(r.title, field: "panel.title", max: 256, allowEmpty: false)
        let project = try nullable(r.project, field: "panel.project", max: 256)
        let env = try nullable(r.env, field: "panel.env", max: 256)
        try list(r.names, field: "panel.names", min: 0)
        try list(r.missing, field: "panel.missing", min: 0)
        _ = try Field.text(r.command, field: "panel.command", max: 16_384)
        _ = try Field.text(r.cwd, field: "panel.cwd", max: 4096)
        if let d = r.detail { _ = try Field.text(d, field: "panel.detail", max: 1024) }
        let chain = try chain(r.chain, min: r.verified ? 1 : 0)
        if let w = r.whyUnverified { _ = try Field.text(w, field: "panel.whyUnverified", max: 1024) }
        let agent = try nullable(r.agent, field: "panel.agent", max: 256)
        var offered: Set<ApprovalDuration> = []
        for (i, raw) in r.durations.enumerated() {
            guard let d = ApprovalDuration(rawValue: raw) else {
                let all = ApprovalDuration.allCases.map(\.rawValue).joined(separator: ", ")
                throw HelperError(.badRequest, "`panel.durations[\(i)]` must be one of \(all)")
            }
            guard offered.insert(d).inserted else { throw HelperError(.badRequest, "`panel.durations` lists `\(raw)` twice") }
        }
        guard r.maxMinutes == PanelLimits.approvalMaxMinutes else {
            throw HelperError(.badRequest, "`panel.maxMinutes` must be \(PanelLimits.approvalMaxMinutes)")
        }
        let restricted = r.op == "run" || !r.verified || agent != nil
        let detail = r.detail.map { shown($0.trimmingCharacters(in: .whitespacesAndNewlines), 300) } ?? ""
        let why = r.whyUnverified.map { shown($0, 240) } ?? ""
        return ApprovalModel(
            op: shown(r.op, 64),
            title: shown(r.title, 160),
            project: project.map { shown($0, 256) },
            env: env.map { shown($0, 256) },
            names: r.names.map { shown($0, 1024) },
            missing: r.missing.map { shown($0, 1024) },
            command: shown(r.command, r.op == "run" ? 16_384 : 400),
            cwd: shown(r.cwd, 4096),
            detail: detail.isEmpty ? nil : detail,
            chain: chain,
            verified: r.verified,
            whyUnverified: why.isEmpty ? nil : why,
            agent: agent.map { shown($0, 80) },
            durations: restricted ? [] : ApprovalDuration.allCases.filter { offered.contains($0) },
            maxMinutes: r.maxMinutes
        )
    }

    private static func token(_ r: TokenPanelRequest) throws -> TokenModel {
        _ = try Field.text(r.project, field: "panel.project", max: 256, allowEmpty: false)
        _ = try Field.text(r.env, field: "panel.env", max: 256, allowEmpty: false)
        try list(r.names, field: "panel.names", min: 1)
        guard Set(r.names).count == r.names.count else { throw HelperError(.badRequest, "`panel.names` lists a name twice") }
        _ = try Field.text(r.cwd, field: "panel.cwd", max: 4096)
        let chain = try chain(r.chain, min: 2)
        let root = try chainItem(r.root, field: "panel.root")
        let rootPath = try nullable(r.rootPath, field: "panel.rootPath", max: 4096)
        let agent = try nullable(r.agent, field: "panel.agent", max: 256)
        if let l = r.label { _ = try Field.text(l, field: "panel.label", max: 256) }
        let options = TokenDurationOption.allCases.map(\.rawValue)
        guard r.durations.count == options.count, Set(r.durations) == Set(options) else {
            throw HelperError(.badRequest, "`panel.durations` must be exactly \(options.joined(separator: ", "))")
        }
        guard let preselect = TokenDurationOption(rawValue: r.preselect) else {
            throw HelperError(.badRequest, "`panel.preselect` must be one of \(options.joined(separator: ", "))")
        }
        guard r.maxMinutes == PanelLimits.tokenMaxMinutes else {
            throw HelperError(.badRequest, "`panel.maxMinutes` must be \(PanelLimits.tokenMaxMinutes)")
        }
        if preselect == .custom && r.customMinutes == nil {
            throw HelperError(.badRequest, "missing field `panel.customMinutes` (preselect is custom)")
        }
        if let m = r.customMinutes, m < 1 || m > r.maxMinutes {
            throw HelperError(.badRequest, "`panel.customMinutes` must be between 1 and \(r.maxMinutes)")
        }
        let label = r.label.map { shown($0, 64) } ?? ""
        return TokenModel(
            project: shown(r.project, 256),
            env: shown(r.env, 256),
            names: r.names.map { shown($0, 1024) },
            wireNames: r.names,
            cwd: shown(r.cwd, 4096),
            chain: chain,
            root: root,
            rootPath: rootPath.map { shown($0, 300) },
            agent: agent.map { shown($0, 80) },
            label: label.isEmpty ? nil : label,
            preselect: preselect,
            customMinutes: r.customMinutes,
            maxMinutes: r.maxMinutes
        )
    }
}

// MARK: - Texts (ARCHITECTURE §12.3)

enum PanelText {
    /// chainText: names joined with ` ← `, ` (pid)` after agent and root items.
    static func chain(_ items: [ChainEntry]) -> String {
        items.map(\.shown).joined(separator: " \u{2190} ")
    }

    /// `PROJECT [ENV]`.
    static func place(project: String?, env: String?) -> String? {
        switch (project, env) {
        case (nil, nil): return nil
        case (let p?, nil): return p
        case (nil, let e?): return "[\(e)]"
        case (let p?, let e?): return "\(p) [\(e)]"
        }
    }

    /// The first `shown` items, then `and N more`.
    static func list(_ xs: [String], shown: Int = PanelLimits.shownNames) -> String {
        let head = xs.prefix(shown).joined(separator: ", ")
        return xs.count > shown ? "\(head) and \(xs.count - shown) more" : head
    }
}

extension ApprovalModel {
    var placeLine: String? {
        if op == "run" {
            return "Requested secrets" + (project.map { " from \($0)" } ?? "") + (env.map { " (\($0))" } ?? "")
        }
        return PanelText.place(project: project, env: env)
    }
    var namesLine: String? { names.isEmpty ? nil : PanelText.list(names) }
    var missingLine: String? {
        missing.isEmpty ? nil : "no entry in \(env ?? "this environment"): " + PanelText.list(missing)
    }
    var commandLine: String? { command.isEmpty ? nil : command }
    var cwdLine: String? { cwd.isEmpty ? nil : "in \(cwd)" }
    /// The chain line, only for a verified requester (the unverified line replaces it).
    var chainLine: String? { verified && !chain.isEmpty ? PanelText.chain(chain) : nil }
    var unverifiedLine: String? {
        verified ? nil : "This process could not be verified (\(whyUnverified ?? "no reason given")). This approval covers this request only."
    }
    var agentLine: String? {
        agent.map { "Requested by an AI agent (\($0)). This approval covers this request only." }
    }
}

extension TokenModel {
    /// `claude (4242) asks for a token`, or the root's `zsh (5100) asks for a token` when no agent was detected.
    var title: String { "\(agent ?? root.label) asks for a token" }
    var noAgentLine: String? { agent == nil ? "No AI agent was detected in this process chain." : nil }
    var labelLine: String? { label.map { "It calls itself \"\($0)\" (its own claim, not verified)" } }
    var chainLine: String { PanelText.chain(chain) }
    var boundLine: String {
        "Bound to \(root.label): only processes it started can use the token, and the token ends when it exits."
    }
    var placeLine: String { "\(project) [\(env)]" }
    var cwdLine: String? { cwd.isEmpty ? nil : "in \(cwd)" }
    static let footer = "The token lets these programs run with the secrets. It never reveals, copies or changes them."
}

// MARK: - State and decision

/// What the controls show. `ticked` is per name (token panel). Custom…'s number is kept as typed.
struct PanelState: Equatable {
    var approval: ApprovalDuration = .once
    var token: TokenDurationOption = .minutes60
    var customValue: String = ""
    var customUnit: CustomUnit = .minutes
    var ticked: [Bool] = []
}

/// The `state` of `panel-snapshot` and `debug-decision` (debug only): the controls as a person left them.
struct PanelStateRequest: Decodable {
    let duration: String?
    let customValue: String?
    let customUnit: String?
    let unticked: [String]?

    enum CodingKeys: String, CodingKey {
        case duration
        case customValue = "custom_value"
        case customUnit = "custom_unit"
        case unticked
    }
}

enum Decision {
    static func approval(_ choice: JSONValue) -> JSONValue {
        .object([(Key.kind, .string("approval")), (Key.choice, choice)])
    }

    static func minutes(_ m: Int) -> JSONValue {
        .object([(Key.type, .string("minutes")), (Key.minutes, .int(m))])
    }

    static var once: JSONValue { approval(.object([(Key.type, .string("once"))])) }
}

extension PanelModel {
    var customUnits: [CustomUnit] {
        switch self {
        case .approval: return [.minutes, .hours]
        case .token: return [.minutes, .hours, .days]
        }
    }

    var maxMinutes: Int {
        switch self {
        case .approval(let a): return a.maxMinutes
        case .token(let t): return t.maxMinutes
        }
    }

    /// Custom…'s minutes: 1 to `customDigits` ASCII digits times the unit, within 1...max; nil otherwise (the
    /// Approve / Allow button is then disabled).
    static func customMinutes(value: String, unit: CustomUnit, max: Int) -> Int? {
        let digits = value.trimmingCharacters(in: .whitespaces)
        guard !digits.isEmpty, digits.count <= PanelLimits.customDigits,
              digits.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
              let n = Int(digits) else { return nil }
        let (m, overflow) = n.multipliedReportingOverflow(by: unit.minutes)
        guard !overflow, m >= 1, m <= max else { return nil }
        return m
    }

    /// How Custom… shows `minutes`: in the largest unit that divides it.
    static func customParts(_ minutes: Int, units: [CustomUnit]) -> (String, CustomUnit) {
        for unit in units.reversed() where minutes % unit.minutes == 0 {
            return (String(minutes / unit.minutes), unit)
        }
        return (String(minutes), .minutes)
    }

    /// Once preselected (approval); `preselect` (token), all names ticked. Custom… starts from the preselected
    /// duration (a session preselection starts it at 1 day; an approval at 30 minutes).
    func initialState() -> PanelState {
        var s = PanelState()
        switch self {
        case .approval:
            s.approval = .once
            (s.customValue, s.customUnit) = ("30", .minutes)
        case .token(let t):
            s.token = t.preselect
            s.ticked = Array(repeating: true, count: t.wireNames.count)
            let start = t.preselect == .custom ? (t.customMinutes ?? 60) : (t.preselect.presetMinutes ?? 1440)
            (s.customValue, s.customUnit) = PanelModel.customParts(start, units: customUnits)
        }
        return s
    }

    /// The initial state with a debug `state` applied (refused when it names something the panel does not offer).
    func state(applying req: PanelStateRequest?) throws -> PanelState {
        var s = initialState()
        guard let req else { return s }
        switch self {
        case .approval(let a):
            if let d = req.duration {
                guard let option = ApprovalDuration(rawValue: d), a.durations.contains(option) else {
                    throw HelperError(.badRequest, "`state.duration` is not offered by this panel")
                }
                s.approval = option
            }
            if let u = req.unticked, !u.isEmpty {
                throw HelperError(.badRequest, "`state.unticked` applies to the token panel only")
            }
        case .token(let t):
            if let d = req.duration {
                guard let option = TokenDurationOption(rawValue: d) else {
                    throw HelperError(.badRequest, "`state.duration` is not offered by this panel")
                }
                s.token = option
            }
            for (i, name) in (req.unticked ?? []).enumerated() {
                guard let k = t.wireNames.firstIndex(of: name) else {
                    throw HelperError(.badRequest, "`state.unticked[\(i)]` is not a name of this panel")
                }
                s.ticked[k] = false
            }
        }
        if let v = req.customValue {
            _ = try Field.text(v, field: "state.custom_value", max: 32)
            s.customValue = v
        }
        if let u = req.customUnit {
            guard let unit = CustomUnit(rawValue: u), customUnits.contains(unit) else {
                throw HelperError(.badRequest, "`state.custom_unit` must be one of \(customUnits.map(\.rawValue).joined(separator: ", "))")
            }
            s.customUnit = unit
        }
        return s
    }

    /// Whether Custom… is the selected item.
    func isCustom(_ s: PanelState) -> Bool {
        switch self {
        case .approval(let a): return !a.durations.isEmpty && s.approval == .custom
        case .token: return s.token == .custom
        }
    }

    /// The decision the Approve / Allow button would send (types.ts PanelDecision), or nil while it is disabled
    /// (Custom… outside 1...maxMinutes or not a whole number; no name ticked).
    func decision(_ s: PanelState) -> JSONValue? {
        switch self {
        case .approval(let a):
            guard !a.durations.isEmpty, a.durations.contains(s.approval) else { return Decision.once }
            switch s.approval {
            case .once:
                return Decision.once
            case .minutes15, .minutes60, .minutes240:
                return Decision.approval(Decision.minutes(s.approval.presetMinutes!))
            case .untilLock:
                return Decision.approval(.object([(Key.type, .string("until-lock"))]))
            case .custom:
                guard let m = PanelModel.customMinutes(value: s.customValue, unit: s.customUnit, max: a.maxMinutes),
                      customUnits.contains(s.customUnit) else { return nil }
                return Decision.approval(Decision.minutes(m))
            }
        case .token(let t):
            let names = zip(t.wireNames, s.ticked).filter { $0.1 }.map { JSONValue.string($0.0) }
            guard !names.isEmpty, s.ticked.count == t.wireNames.count else { return nil }
            let duration: JSONValue
            switch s.token {
            case .minutes15, .minutes60, .minutes240:
                duration = Decision.minutes(s.token.presetMinutes!)
            case .session:
                duration = .object([(Key.type, .string("session"))])
            case .custom:
                guard let m = PanelModel.customMinutes(value: s.customValue, unit: s.customUnit, max: t.maxMinutes) else {
                    return nil
                }
                duration = Decision.minutes(m)
            }
            return .object([(Key.kind, .string("token")), (Key.names, .array(names)), (Key.duration, duration)])
        }
    }
}

/// `debug-decision {panel, state?}` (debug, never shows UI): the decision the panel's Approve / Allow button would
/// send in that state, as the live panel computes it: `{type:'decision', enabled, decision: PanelDecision | null}`.
enum DebugDecision {
    struct Request: Decodable {
        let panel: PanelRequest
        let state: PanelStateRequest?
        let tokenAnswer: TokenPanelAnswer?
        let runAnswer: RunPanelAnswer?
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let model = try PanelModel(validating: req.panel)
        let decision: JSONValue?
        if let answer = req.tokenAnswer {
            guard case .token(let token) = model, req.state == nil, req.runAnswer == nil else {
                throw HelperError(.badRequest, "tokenAnswer requires a token panel without state")
            }
            decision = answer.decision(for: token)
        } else if let answer = req.runAnswer {
            guard case .approval(let run) = model, run.op == "run", req.state == nil else {
                throw HelperError(.badRequest, "runAnswer requires a run panel without state")
            }
            decision = answer.decision(for: run)
        } else {
            decision = model.decision(try model.state(applying: req.state))
        }
        return .object([
            (Key.type, .string(ResponseType.decision)),
            (Key.enabled, .bool(decision != nil)),
            (Key.decision, decision ?? .null),
        ])
    }
}
