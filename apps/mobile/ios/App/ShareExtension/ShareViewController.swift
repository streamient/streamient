import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    private let appGroupId = "group.com.streamient.mobile"
    private let status = UILabel()
    private var receiving = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.text = "Preparing shared item…"
        status.font = .preferredFont(forTextStyle: .body)
        status.adjustsFontForContentSizeCategory = true
        status.textAlignment = .center
        status.numberOfLines = 0
        status.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(status)
        NSLayoutConstraint.activate([
            status.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            status.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            status.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24)
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !receiving else { return }
        receiving = true
        Task {
            do {
                try await receiveShare()
                finish(title: "Ready to import", message: "Open Streamient to choose a project and save the item.")
            } catch {
                finish(title: "Could not share this item", message: "Try sharing a link, document, email or plain text.")
            }
        }
    }

    private func receiveShare() async throws {
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        guard !items.isEmpty, let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId) else { throw CocoaError(.fileNoSuchFile) }
        let id = UUID().uuidString.lowercased()
        var folder = group.appendingPathComponent("Incoming", isDirectory: true).appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        try? folder.setResourceValues(resourceValues)
        do {
            var texts: [String] = []
            var links: [String] = []
            var file: [String: String]?
            attachments: for item in items {
                for provider in item.attachments ?? [] {
                    if let copied = try await copySharedFile(provider, id: id, folder: folder) {
                        file = copied
                        break attachments
                    }
                    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier), let value = await loadValue(provider, type: UTType.url.identifier) {
                        // A provider can supply a file URL as well as a public URL.
                        if let url = value as? URL, !url.isFileURL { links.append(url.absoluteString) }
                        else if let text = value as? String, !text.hasPrefix("file:") { links.append(text) }
                    }
                    if provider.hasItemConformingToTypeIdentifier(UTType.text.identifier), let value = await loadValue(provider, type: UTType.text.identifier) {
                        if let text = value as? String { texts.append(text) }
                        else if let text = value as? NSAttributedString { texts.append(text.string) }
                    }
                }
                if let text = item.attributedContentText?.string, !texts.contains(text) { texts.append(text) }
            }
            let title = items.compactMap { $0.attributedTitle?.string }.first ?? ""
            guard file != nil || !links.isEmpty || texts.contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { throw CocoaError(.fileReadCorruptFile) }
            let payload: [String: Any] = ["id": id, "createdAt": Date().timeIntervalSince1970 * 1000, "title": title, "texts": texts, "links": links, "files": file.map { [$0] } ?? []]
            let data = try JSONSerialization.data(withJSONObject: payload)
            try data.write(to: folder.appendingPathComponent("share.json"), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    private func copySharedFile(_ provider: NSItemProvider, id: String, folder: URL) async throws -> [String: String]? {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        let suggestedName = provider.suggestedName ?? ""
        let namedFile = !(suggestedName as NSString).pathExtension.isEmpty
        let fileType = types.first { $0.conforms(to: .emailMessage) || $0.conforms(to: .pdf) }
            ?? types.first { $0.conforms(to: .content) && !$0.conforms(to: .url) && (namedFile || !$0.conforms(to: .text)) }
        let destination = folder.appendingPathComponent("document")
        var sourceName: String?
        if let fileType {
            sourceName = await withCheckedContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: fileType.identifier) { source, _ in
                    guard let source else { continuation.resume(returning: nil); return }
                    do {
                        try FileManager.default.copyItem(at: source, to: destination)
                        continuation.resume(returning: source.lastPathComponent)
                    } catch {
                        continuation.resume(returning: nil)
                    }
                }
            }
        }
        if sourceName == nil, provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
           let source = await loadValue(provider, type: UTType.fileURL.identifier) as? URL, source.isFileURL {
            let group = folder.deletingLastPathComponent().deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL
            let sourcePath = source.resolvingSymlinksInPath().standardizedFileURL.pathComponents
            guard !sourcePath.starts(with: group.pathComponents) else { throw CocoaError(.fileReadNoPermission) }
            let granted = source.startAccessingSecurityScopedResource()
            defer { if granted { source.stopAccessingSecurityScopedResource() } }
            try FileManager.default.copyItem(at: source, to: destination)
            sourceName = source.lastPathComponent
        }
        guard let sourceName else {
            if fileType != nil || provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) { throw CocoaError(.fileReadUnknown) }
            return nil
        }
        let suppliedName = namedFile ? suggestedName : sourceName
        let basename = (suppliedName.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
        let cleaned = basename.components(separatedBy: .controlCharacters).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        let name = cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "Shared document" : cleaned
        let type = fileType ?? UTType(filenameExtension: (name as NSString).pathExtension)
        let mimeType = type?.conforms(to: .emailMessage) == true ? "message/rfc822" : type?.preferredMIMEType ?? "application/octet-stream"
        return ["uri": "streamient-share://\(id)/document", "name": name, "mimeType": mimeType]
    }

    private func loadValue(_ provider: NSItemProvider, type: String) async -> NSSecureCoding? {
        return await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in continuation.resume(returning: value) }
        }
    }

    private func finish(title: String, message: String) {
        status.text = message
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Done", style: .default) { [weak self] _ in
            self?.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
        })
        present(alert, animated: true)
    }
}
