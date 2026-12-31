import AuthenticationServices
import UIKit
import Capacitor
import Foundation

@objc(StreamientFileReaderPlugin)
public class StreamientFileReaderPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StreamientFileReaderPlugin"
    public let jsName = "StreamientFileReader"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAuthentication", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setForwardingProjects", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPendingShares", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "acknowledgeShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeSharedFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readChunk", returnType: CAPPluginReturnPromise)
    ]
    private var authentication: (session: ASWebAuthenticationSession, call: CAPPluginCall)?
    private let maximumChunkBytes = 20_000_000

    @objc func setForwardingProjects(_ call: CAPPluginCall) {
        guard let projects = call.getArray("projects", [String: String].self),
              let defaults = UserDefaults(suiteName: "group.com.streamient.mobile") else {
            call.reject("Unable to update forwarding projects")
            return
        }
        defaults.set(["projects": projects, "activeProjectId": call.getString("activeProjectId") ?? ""], forKey: "emailForwarding")
        call.resolve()
    }

    @objc func getPendingShares(_ call: CAPPluginCall) {
        do {
            let incoming = try incomingFolder()
            let manager = FileManager.default
            var shares: [[String: Any]] = []
            if manager.fileExists(atPath: incoming.path) {
                for folder in try manager.contentsOfDirectory(at: incoming, includingPropertiesForKeys: nil) {
                    guard UUID(uuidString: folder.lastPathComponent) != nil else { continue }
                    let metadata = folder.appendingPathComponent("share.json")
                    guard manager.fileExists(atPath: metadata.path) else { continue }
                    if let share = try JSONSerialization.jsonObject(with: Data(contentsOf: metadata)) as? [String: Any] { shares.append(share) }
                }
            }
            // Shares received by the previous extension version were stored in app-group preferences.
            if let legacy = UserDefaults(suiteName: "group.com.streamient.mobile")?.dictionary(forKey: "share-target-data") {
                shares.append(legacy.merging(["id": "legacy-ios", "createdAt": 0]) { _, new in new })
            }
            shares.sort { ($0["createdAt"] as? Double ?? 0) < ($1["createdAt"] as? Double ?? 0) }
            call.resolve(["shares": shares])
        } catch { call.reject("Unable to load pending shares", nil, error) }
    }

    @objc func acknowledgeShare(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        if id == "legacy-ios" {
            UserDefaults(suiteName: "group.com.streamient.mobile")?.removeObject(forKey: "share-target-data")
            call.resolve()
            return
        }
        guard UUID(uuidString: id) != nil else { call.reject("Invalid share ID"); return }
        do {
            let folder = try incomingFolder().appendingPathComponent(id, isDirectory: true)
            try removeIfPresent(folder.appendingPathComponent("share.json"))
            try removeEmptyFolder(folder)
            call.resolve()
        } catch { call.reject("Unable to acknowledge the shared item", nil, error) }
    }

    @objc func stat(_ call: CAPPluginCall) {
        do {
            let url = try fileURL(call.getString("uri") ?? "")
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard let size = attributes[.size] as? NSNumber else {
                call.reject("The shared file size is unavailable")
                return
            }
            call.resolve(["size": size.int64Value])
        } catch {
            call.reject("Unable to inspect the shared file", nil, error)
        }
    }

    @objc func readChunk(_ call: CAPPluginCall) {
        let offset = call.getInt("offset") ?? 0
        let length = call.getInt("length") ?? 0
        guard offset >= 0, length > 0, length <= maximumChunkBytes else {
            call.reject("Invalid chunk range")
            return
        }
        do {
            let url = try fileURL(call.getString("uri") ?? "")
            let granted = url.startAccessingSecurityScopedResource()
            defer { if granted { url.stopAccessingSecurityScopedResource() } }
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(offset))
            let data = try handle.read(upToCount: length) ?? Data()
            call.resolve(["data": data.base64EncodedString(), "bytesRead": data.count])
        } catch {
            call.reject("Unable to read the shared file", nil, error)
        }
    }

    @objc func removeSharedFile(_ call: CAPPluginCall) {
        do {
            let url = try fileURL(call.getString("uri") ?? "").resolvingSymlinksInPath().standardizedFileURL
            let incoming = try incomingFolder().resolvingSymlinksInPath().standardizedFileURL
            let folder = url.deletingLastPathComponent()
            guard folder.deletingLastPathComponent() == incoming, UUID(uuidString: folder.lastPathComponent) != nil else { call.resolve(); return }
            try removeIfPresent(url)
            try removeEmptyFolder(folder)
            call.resolve()
        } catch { call.reject("Unable to remove shared copy", nil, error) }
    }

    private func incomingFolder() throws -> URL {
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.streamient.mobile") else { throw CocoaError(.fileNoSuchFile) }
        return group.appendingPathComponent("Incoming", isDirectory: true)
    }

    private func removeIfPresent(_ url: URL) throws {
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    private func removeEmptyFolder(_ folder: URL) throws {
        if FileManager.default.fileExists(atPath: folder.path), try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty { try FileManager.default.removeItem(at: folder) }
    }

    private func fileURL(_ value: String) throws -> URL {
        if let url = URL(string: value) {
            if url.isFileURL { return url }
            if url.scheme == "streamient-share", let id = url.host, UUID(uuidString: id) != nil, url.path == "/document" {
                return try incomingFolder().appendingPathComponent(id, isDirectory: true).appendingPathComponent("document")
            }
        }
        guard value.hasPrefix("/") else { throw NSError(domain: "StreamientFileReader", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unsupported shared URI"]) }
        return URL(fileURLWithPath: value)
    }

    // Shares Safari sign-in state and returns the OAuth callback without an "Open in app" prompt.
    @objc func authenticate(_ call: CAPPluginCall) {
        guard let url = URL(string: call.getString("url") ?? ""), url.scheme == "https", let scheme = call.getString("scheme"), scheme == "com.streamient.mobile" else { call.reject("Invalid sign-in URL"); return }
        DispatchQueue.main.async {
            self.endAuthentication()
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] callback, error in
                guard let self, self.authentication?.call === call else { return }
                self.authentication = nil
                if let callback { call.resolve(["url": callback.absoluteString]) } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { call.resolve([:]) } else { call.reject(error?.localizedDescription ?? "Sign-in failed") }
            }
            session.presentationContextProvider = self
            self.authentication = (session, call)
            if !session.start() { self.authentication = nil; call.reject("Could not open sign-in") }
        }
    }
    @objc func cancelAuthentication(_ call: CAPPluginCall) { DispatchQueue.main.async { self.endAuthentication(); call.resolve([:]) } }
    // Settles the pending JavaScript call because cancel() may not invoke the completion handler.
    private func endAuthentication() { guard let current = authentication else { return }; authentication = nil; current.session.cancel(); current.call.resolve([:]) }
}

extension StreamientFileReaderPlugin: ASWebAuthenticationPresentationContextProviding {
    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { bridge?.webView?.window ?? ASPresentationAnchor() }
}
