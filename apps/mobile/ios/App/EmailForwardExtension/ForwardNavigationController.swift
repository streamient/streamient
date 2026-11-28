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
        let items = navigationController?.extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        guard items.count == 1, let item = items.first, let attachments = item.attachments, attachments.count == 1,
              let provider = attachments.first, let type = provider.registeredTypeIdentifiers.compactMap({ UTType($0) }).first(where: { $0.conforms(to: .emailMessage) }) else {
            showError("Email message required", "Share a whole email message to forward it to Streamient.")
            return
        }
        guard MFMailComposeViewController.canSendMail() else {
            showError("Mail account required", "Set up an account in Mail, then share this item again.")
            return
        }
        preparing = true
        Task {
            defer { preparing = false }
            do {
                let attachment = try await emailAttachment(provider, type: type)
                guard view.window != nil else { return }
                let composer = MFMailComposeViewController()
                composer.mailComposeDelegate = self
                composer.setToRecipients([address])
                if let subject = item.attributedTitle?.string { composer.setSubject(subject) }
                if let body = item.attributedContentText?.string { composer.setMessageBody(body, isHTML: false) }
                composer.addAttachmentData(attachment.data, mimeType: "message/rfc822", fileName: attachment.name)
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

private func emailAttachment(_ provider: NSItemProvider, type: UTType) async throws -> (data: Data, name: String) {
    let suggestedName = provider.suggestedName ?? ""
    return try await withCheckedThrowingContinuation { continuation in
        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
            guard let url else { continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown)); return }
            continuation.resume(with: Result {
                let source = url.resolvingSymlinksInPath().standardizedFileURL
                let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.streamient.mobile")
                if let group, source.pathComponents.starts(with: group.resolvingSymlinksInPath().standardizedFileURL.pathComponents) { throw CocoaError(.fileReadNoPermission) }
                guard try source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw CocoaError(.fileReadCorruptFile) }
                let suppliedName = suggestedName.isEmpty ? url.lastPathComponent : suggestedName
                let basename = (suppliedName as NSString).lastPathComponent.components(separatedBy: .controlCharacters).joined()
                let name = (basename as NSString).pathExtension.lowercased() == "eml" ? basename : "Forwarded message.eml"
                return (try Data(contentsOf: source, options: .mappedIfSafe), name)
            })
        }
    }
}
