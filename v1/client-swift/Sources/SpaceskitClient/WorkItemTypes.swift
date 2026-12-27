import Foundation

public enum WorkItemKind: String, Codable, Sendable, Equatable, CaseIterable {
    case plan
    case command
    case fileChange
    case toolCall
    case collabAgent
    case webSearch
    case image
    case reasoning
    case message
    case artifact
    case status
}

public enum WorkItemStatus: String, Codable, Sendable, Equatable, CaseIterable {
    case pending
    case inProgress
    case completed
    case failed
    case cancelled
}

public enum WorkItemEventKind: String, Codable, Sendable, Equatable, CaseIterable {
    case started
    case updated
    case delta
    case completed
    case failed
}

public struct WorkItemBody: Codable, Sendable, Equatable {
    public let mimeType: String
    public let text: String?
    public let data: [String: AnyCodable]?

    public init(mimeType: String, text: String? = nil, data: [String: AnyCodable]? = nil) {
        self.mimeType = mimeType
        self.text = text
        self.data = data
    }
}

public struct WorkItemPlanStep: Codable, Sendable, Equatable {
    public let step: String
    public let status: WorkItemStatus

    public init(step: String, status: WorkItemStatus) {
        self.step = step
        self.status = status
    }
}

public struct WorkItemPlan: Codable, Sendable, Equatable {
    public let explanation: String?
    public let steps: [WorkItemPlanStep]

    public init(explanation: String? = nil, steps: [WorkItemPlanStep]) {
        self.explanation = explanation
        self.steps = steps
    }
}

public struct WorkItemArtifact: Codable, Sendable, Equatable {
    public let id: String?
    public let title: String?
    public let path: String?
    public let uri: String?
    public let mimeType: String?
    public let previewText: String?
    public let body: WorkItemBody?

    public init(
        id: String? = nil,
        title: String? = nil,
        path: String? = nil,
        uri: String? = nil,
        mimeType: String? = nil,
        previewText: String? = nil,
        body: WorkItemBody? = nil
    ) {
        self.id = id
        self.title = title
        self.path = path
        self.uri = uri
        self.mimeType = mimeType
        self.previewText = previewText
        self.body = body
    }
}

public struct WorkItem: Codable, Sendable, Equatable {
    public let id: String
    public let kind: WorkItemKind
    public let status: WorkItemStatus?
    public let title: String?
    public let summary: String?
    public let body: WorkItemBody?
    public let plan: WorkItemPlan?
    public let artifact: WorkItemArtifact?
    public let payload: [String: AnyCodable]?

    public init(
        id: String,
        kind: WorkItemKind,
        status: WorkItemStatus? = nil,
        title: String? = nil,
        summary: String? = nil,
        body: WorkItemBody? = nil,
        plan: WorkItemPlan? = nil,
        artifact: WorkItemArtifact? = nil,
        payload: [String: AnyCodable]? = nil
    ) {
        self.id = id
        self.kind = kind
        self.status = status
        self.title = title
        self.summary = summary
        self.body = body
        self.plan = plan
        self.artifact = artifact
        self.payload = payload
    }
}

public struct WorkItemEvent: Codable, Sendable, Equatable {
    public let event: WorkItemEventKind
    public let workItem: WorkItem
    public let delta: WorkItemBody?

    public init(event: WorkItemEventKind, workItem: WorkItem, delta: WorkItemBody? = nil) {
        self.event = event
        self.workItem = workItem
        self.delta = delta
    }
}

public struct WorkItemEventPayload: Codable, Sendable, Equatable {
    public let event: WorkItemEvent
    public let agentId: String?

    public init(event: WorkItemEvent, agentId: String? = nil) {
        self.event = event
        self.agentId = agentId
    }
}
