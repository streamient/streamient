import UIKit
import MessageUI
import UniformTypeIdentifiers

final class ForwardNavigationController: UINavigationController {
    override func viewDidLoad() {
        super.viewDidLoad()
        setViewControllers([ForwardProjectPicker(style: .insetGrouped)], animated: false)
    }
}

private final class ForwardProjectPicker: UITableViewController, MFMailComposeViewControllerDelegate {
    private var destinations: [[String: String]] = []
    private var activeID = ""
    private var preparing = false

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Email to Streamient"
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(finish))
        let snapshot = UserDefaults(suiteName: "group.com.streamient.mobile")?.dictionary(forKey: "emailForwarding")
        destinations = (snapshot?["projects"] as? [[String: String]] ?? []).filter {
            !($0["name"] ?? "").isEmpty && !($0["address"] ?? "").isEmpty
        }
        activeID = snapshot?["activeProjectId"] as? String ?? ""
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 1 }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        destinations.isEmpty ? nil : "Choose a project"
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        destinations.isEmpty ? "Open Streamient and sign in to an account with email forwarding enabled." : nil
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { destinations.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        let project = destinations[indexPath.row]
        cell.textLabel?.text = project["name"]
        cell.detailTextLabel?.text = project["address"]
        cell.detailTextLabel?.numberOfLines = 0
        cell.accessoryType = project["id"] == activeID ? .checkmark : .none
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard !preparing, let address = destinations[indexPath.row]["address"] else { return }
        guard MFMailComposeViewController.canSendMail() else {
            showError("Mail account required", "Set up an account in Mail, then share this item again.")
            return
        }
        preparing = true
        let items = navigationController?.extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        Task {
            defer { preparing = false }
            do {
                let draft = try await SharedMailDraft(items)
                guard view.window != nil else { return }
                let composer = MFMailComposeViewController()
                composer.mailComposeDelegate = self
                composer.setToRecipients([address])
                if let subject = draft.subject { composer.setSubject(subject) }
                composer.setMessageBody(draft.paragraphs.joined(separator: "\n\n"), isHTML: false)
                for file in draft.files { composer.addAttachmentData(file.data, mimeType: file.mimeType, fileName: file.name) }
                present(composer, animated: true)
            } catch {
                showError("Could not prepare email", "The shared content could not be read. Try sharing the item again.")
            }
        }
    }

    func mailComposeController(_ controller: MFMailComposeViewController, didFinishWith result: MFMailComposeResult, error: Error?) {
        controller.dismiss(animated: true) {
            if result == .failed || error != nil {
                self.showError("Could not send email", error?.localizedDescription ?? "Please try again.")
            } else { self.finish() }
        }
    }

    private func showError(_ title: String, _ message: String) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Done", style: .default) { _ in self.finish() })
        present(alert, animated: true)
    }

    @objc private func finish() {
        navigationController?.extensionContext?.completeRequest(returningItems: nil)
    }
}

private struct SharedMailDraft {
    struct Attachment {
        let data: Data
        let name: String
        let mimeType: String
    }

    let subject: String?
    var paragraphs: [String] = []
    var files: [Attachment] = []

    init(_ items: [NSExtensionItem]) async throws {
        subject = items.compactMap { $0.attributedTitle?.string }.first
        for item in items {
            append(item.attributedContentText?.string)
            for provider in item.attachments ?? [] {
                if let attachment = try await Self.attachment(from: provider) {
                    files.append(attachment)
                } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    let url = try await Self.url(provider, type: .url)
                    guard !url.isFileURL else { throw CocoaError(.fileReadCorruptFile) }
                    append(url.absoluteString)
                } else if provider.hasItemConformingToTypeIdentifier(UTType.text.identifier) {
                    let value = try await Self.value(provider, type: .text)
                    guard let text = Self.text(value) else { throw CocoaError(.fileReadCorruptFile) }
                    append(text)
                } else { throw CocoaError(.fileReadUnsupportedScheme) }
            }
        }
        guard !files.isEmpty || !paragraphs.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
    }

    private mutating func append(_ value: String?) {
        if let value, !value.isEmpty, !paragraphs.contains(value) { paragraphs.append(value) }
    }

    private static func text(_ value: NSSecureCoding) -> String? {
        if let text = value as? String { return text }
        if let text = value as? NSAttributedString { return text.string }
        if let data = value as? Data { return String(data: data, encoding: .utf8) }
        return nil
    }

    private static func url(_ provider: NSItemProvider, type: UTType) async throws -> URL {
        if provider.canLoadObject(ofClass: NSURL.self) {
            return try await withCheckedThrowingContinuation { continuation in
                provider.loadObject(ofClass: NSURL.self) { item, error in
                    if let url = item as? URL { continuation.resume(returning: url) }
                    else { continuation.resume(throwing: error ?? CocoaError(.fileReadCorruptFile)) }
                }
            }
        }
        let raw = try await value(provider, type: type)
        if let url = raw as? URL { return url }
        if let string = text(raw), let url = URL(string: string), url.scheme != nil { return url }
        throw CocoaError(.fileReadCorruptFile)
    }

    private static func value(_ provider: NSItemProvider, type: UTType) async throws -> NSSecureCoding {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, error in
                if let item { continuation.resume(returning: item) }
                else { continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown)) }
            }
        }
    }

    private static func attachment(from provider: NSItemProvider) async throws -> Attachment? {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        let suggested = provider.suggestedName ?? ""
        let namedFile = !(suggested as NSString).pathExtension.isEmpty
        let fileType = types.first { $0.conforms(to: .emailMessage) || $0.conforms(to: .pdf) } ?? types.first {
            !$0.conforms(to: .url) && $0.conforms(to: .data) && (namedFile || !types.contains { $0.conforms(to: .url) || $0.conforms(to: .text) })
        }
        if let fileType {
            return try await withCheckedThrowingContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: fileType.identifier) { url, error in
                    guard let url else { continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown)); return }
                    continuation.resume(with: Result { try readFile(url, name: namedFile ? suggested : url.lastPathComponent, type: fileType) })
                }
            }
        }
        guard provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) else { return nil }
        let url = try await url(provider, type: .fileURL)
        guard url.isFileURL else { throw CocoaError(.fileReadCorruptFile) }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        return try readFile(url, name: namedFile ? suggested : url.lastPathComponent, type: nil)
    }

    private static func readFile(_ url: URL, name: String, type: UTType?) throws -> Attachment {
        let source = url.resolvingSymlinksInPath().standardizedFileURL
        let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.streamient.mobile")
        if let group, source.pathComponents.starts(with: group.resolvingSymlinksInPath().standardizedFileURL.pathComponents) { throw CocoaError(.fileReadNoPermission) }
        guard try source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw CocoaError(.fileReadUnsupportedScheme) }
        let filename = (name as NSString).lastPathComponent.components(separatedBy: .controlCharacters).joined()
        let contentType = type ?? UTType(filenameExtension: (name as NSString).pathExtension)
        let mime = contentType?.conforms(to: .emailMessage) == true ? "message/rfc822" : contentType?.preferredMIMEType ?? "application/octet-stream"
        return Attachment(data: try Data(contentsOf: source, options: .mappedIfSafe), name: filename.isEmpty ? "Attachment" : filename, mimeType: mime)
    }
}
