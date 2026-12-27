#include "include/SpacesPairingService.h"
#include <CommonCrypto/CommonDigest.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <dispatch/dispatch.h>
#include <xpc/xpc.h>
#include <atomic>
#include <map>
#include <memory>
#include <vector>
#include <cstring>
#include <os/log.h>

namespace {
constexpr const char *serviceName = "dev.spaceskit.Spaces.host-agent.pairing";
constexpr const char *macIdentifier = "dev.spaceskit.Spaces.mac";
struct Peer {
    enum class ReplyKind { qr, transcript, approval };
    xpc_session_t session = nullptr;
    xpc_object_t reply = nullptr;
    uint64_t handle = 0, request = 0;
    uint8_t digest[32] = {};
    bool authenticated = false;
    ReplyKind replyKind = ReplyKind::qr;
    ~Peer() { if (reply) xpc_release(reply); if (session) xpc_release(session); }
};
struct Service {
    dispatch_queue_t queue = dispatch_queue_create("dev.spaceskit.pairing.listener", DISPATCH_QUEUE_SERIAL);
    xpc_listener_t listener = nullptr;
    xpc_peer_requirement_t requirement = nullptr;
    std::atomic_bool closing{false};
    std::map<uint64_t, std::shared_ptr<Peer>> peers;
    uint64_t lastPeer = 0, lastRequest = 0;
    char team[11] = {};
    spaces_pairing_begin_handler_t begin;
    spaces_pairing_read_handler_t readTranscript;
    spaces_pairing_approve_handler_t approve;
    spaces_pairing_close_handler_t closed;
    spaces_pairing_release_handler_t releaseContext;
    void *context;
    Service(spaces_pairing_begin_handler_t b, spaces_pairing_read_handler_t read, spaces_pairing_approve_handler_t a, spaces_pairing_close_handler_t c,
            spaces_pairing_release_handler_t r, void *ctx) : begin(b), readTranscript(read), approve(a), closed(c), releaseContext(r), context(ctx) {}
    ~Service() {
        if (listener) { xpc_listener_cancel(listener); xpc_release(listener); }
        if (requirement) xpc_release(requirement);
        if (releaseContext) releaseContext(context);
        dispatch_release(queue);
    }
};
using PairingServiceOwner = std::shared_ptr<Service>;

bool copyTeam(char team[11]) {
    SecCodeRef code = nullptr;
    CFDictionaryRef info = nullptr;
    bool ok = SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess;
    if (ok) ok = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) == errSecSuccess;
    if (ok && info) {
        CFTypeRef value = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
        ok = value && CFGetTypeID(value) == CFStringGetTypeID()
            && CFStringGetCString((CFStringRef)value, team, 11, kCFStringEncodingUTF8)
            && std::strlen(team) == 10;
        if (ok) for (size_t i = 0; i < 10; ++i)
            if (!((team[i] >= 'A' && team[i] <= 'Z') || (team[i] >= '0' && team[i] <= '9'))) ok = false;
    } else ok = false;
    if (info) CFRelease(info);
    if (code) CFRelease(code);
    return ok;
}
bool validCeremonyUID(const char *uid) {
    if (!uid || std::strlen(uid) != 36 || std::strncmp(uid, "prc_", 4) != 0 || uid[16] != '7') return false;
    if (uid[20] != '8' && uid[20] != '9' && uid[20] != 'a' && uid[20] != 'b') return false;
    for (size_t i = 4; i < 36; ++i) {
        if (i == 16 || i == 20) continue;
        const char c = uid[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
}

void closePeer(const PairingServiceOwner &service, uint64_t handle) {
    auto found = service->peers.find(handle);
    if (found == service->peers.end()) return;
    auto peer = found->second;
    service->peers.erase(found); // External callbacks cannot find live native transport authority.
    xpc_session_cancel(peer->session);
    service->closed(service->context, handle);
}

bool sendReply(const std::shared_ptr<Peer> &peer, xpc_object_t reply, const uint8_t *bytes, size_t length) {
    xpc_dictionary_set_bool(reply, "success", bytes && length > 0);
    if (bytes && length > 0) xpc_dictionary_set_data(reply, "qr", bytes, length);
    xpc_rich_error_t error = xpc_session_send_message(peer->session, reply);
    if (error) { xpc_release(error); return false; }
    return true;
}
bool sendTranscriptReply(const std::shared_ptr<Peer> &peer, xpc_object_t reply, const uint8_t *bytes, size_t length, bool success) {
    xpc_dictionary_set_bool(reply, "success", success);
    if (success) xpc_dictionary_set_data(reply, "transcript", bytes, length);
    xpc_rich_error_t error = xpc_session_send_message(peer->session, reply);
    if (error) { xpc_release(error); return false; }
    return true;
}

// Only called from the incoming handler of a session with the exact Mac/team requirement.
// XPC checks EVERY delivered message; the nonce binds its verified identity to this connection.
// SecCodeCreateWithXPCMessage confirms actual message provenance without disk-based inspection.
bool bindVerifiedMessage(const PairingServiceOwner &service, const std::shared_ptr<Peer> &peer, xpc_object_t message) {
    SecCodeRef code = nullptr;
    if (SecCodeCreateWithXPCMessage(message, kSecCSDefaultFlags, &code) != errSecSuccess || !code) return false;
    CFRelease(code);
    if (peer->authenticated) return true;
    uint8_t nonce[32];
    if (SecRandomCopyBytes(kSecRandomDefault, sizeof(nonce), nonce) != errSecSuccess) return false;
    CC_SHA256_CTX hash; CC_SHA256_Init(&hash);
    const char domain[] = "spaces.v1/pairing-native-peer";
    CC_SHA256_Update(&hash, domain, sizeof(domain));
    CC_SHA256_Update(&hash, macIdentifier, (CC_LONG)std::strlen(macIdentifier) + 1);
    CC_SHA256_Update(&hash, service->team, sizeof(service->team));
    CC_SHA256_Update(&hash, nonce, sizeof(nonce));
    CC_SHA256_Final(peer->digest, &hash);
    peer->authenticated = true;
    return true;
}

void receive(const PairingServiceOwner &service, const std::shared_ptr<Peer> &peer, xpc_object_t message) {
    if (service->closing.load() || xpc_get_type(message) != XPC_TYPE_DICTIONARY) { closePeer(service, peer->handle); return; }
    const char *method = xpc_dictionary_get_string(message, "method");
    xpc_object_t ttlObject = xpc_dictionary_get_value(message, "ttl_ms");
    const char *readUid = xpc_dictionary_get_string(message, "pairing_ceremony_uid");
    xpc_object_t digestObject = xpc_dictionary_get_value(message, "displayed_transcript_sha256");
    bool isRead = method && !std::strcmp(method, "readPairingTranscript");
    bool isApprove = method && !std::strcmp(method, "approvePairing");
    bool readShape = isRead && xpc_dictionary_get_count(message) == 2 && validCeremonyUID(readUid);
    bool approveShape = isApprove && xpc_dictionary_get_count(message) == 3 && validCeremonyUID(readUid)
        && digestObject && xpc_get_type(digestObject) == XPC_TYPE_DATA && xpc_data_get_length(digestObject) == 32;
    bool shape = xpc_dictionary_get_count(message) == 2 && method && !std::strcmp(method, "beginPairing")
        && ttlObject && xpc_get_type(ttlObject) == XPC_TYPE_UINT64
        && xpc_dictionary_get_uint64(message, "ttl_ms") > 0 && xpc_dictionary_get_uint64(message, "ttl_ms") <= 600000;
    bool valid = (shape || readShape || approveShape) && bindVerifiedMessage(service, peer, message);
    if (!valid) os_log_error(OS_LOG_DEFAULT, "Spaces pairing message refused: shape=%{public}d", shape);
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (!valid || !reply || peer->reply || service->lastRequest == UINT64_MAX || (isRead && !service->readTranscript) || (isApprove && !service->approve)) {
        if (reply) { sendReply(peer, reply, nullptr, 0); xpc_release(reply); }
        closePeer(service, peer->handle); return;
    }
    peer->reply = reply; peer->request = ++service->lastRequest;
    peer->replyKind = isRead ? Peer::ReplyKind::transcript : (isApprove ? Peer::ReplyKind::approval : Peer::ReplyKind::qr);
    if (isRead) {
        if (!service->readTranscript(service->context, peer->handle, peer->request, readUid)) {
            sendTranscriptReply(peer, peer->reply, nullptr, 0, false); closePeer(service, peer->handle); return;
        }
        return;
    }
    if (isApprove) {
        uint8_t digest[32] = {};
        (void)xpc_data_get_bytes(digestObject, digest, 0, sizeof(digest));
        if (!service->approve(service->context, peer->handle, peer->request, readUid, digest)) {
            xpc_dictionary_set_bool(peer->reply, "success", false);
            (void)xpc_session_send_message(peer->session, peer->reply);
            closePeer(service, peer->handle);
        }
        return;
    }
    if (!service->begin(service->context, peer->handle, peer->request, peer->digest,
                        (uint32_t)xpc_dictionary_get_uint64(message, "ttl_ms"))) {
        sendReply(peer, peer->reply, nullptr, 0);
        closePeer(service, peer->handle);
    }
}
} // namespace

extern "C" void *spaces_pairing_service_start(spaces_pairing_begin_handler_t begin,
    spaces_pairing_read_handler_t read_transcript,
    spaces_pairing_approve_handler_t approve,
    spaces_pairing_close_handler_t close, spaces_pairing_release_handler_t release, void *context) {
    auto service = std::make_shared<Service>(begin, read_transcript, approve, close, release, context);
    if (!begin || !read_transcript || !approve || !close || !release || !copyTeam(service->team)) {
        os_log_error(OS_LOG_DEFAULT, "Spaces pairing listener: signing identity unavailable"); return nullptr;
    }
    std::weak_ptr<Service> weak = service;
    xpc_rich_error_t error = nullptr;
    service->listener = xpc_listener_create(serviceName, service->queue, XPC_LISTENER_CREATE_INACTIVE,
        ^(xpc_session_t session) {
            auto owner = weak.lock();
            if (!owner || owner->closing.load() || owner->peers.size() >= 16 || owner->lastPeer == UINT64_MAX) {
                xpc_session_cancel(session); return;
            }
            auto peer = std::make_shared<Peer>();
            peer->session = (xpc_session_t)xpc_retain(session);
            peer->handle = ++owner->lastPeer;
            owner->peers.emplace(peer->handle, peer);
            std::weak_ptr<Peer> weakPeer = peer;
            uint64_t handle = peer->handle;
            // Listener requirements are explicitly NOT inherited by peer sessions (SDK contract).
            xpc_session_set_peer_requirement(session, owner->requirement);
            xpc_session_set_target_queue(session, owner->queue);
            xpc_session_set_cancel_handler(session, ^(xpc_rich_error_t) {
                auto value = weak.lock(); if (value) closePeer(value, handle);
            });
            xpc_session_set_incoming_message_handler(session, ^(xpc_object_t message) {
                auto value = weak.lock(); auto active = weakPeer.lock();
                if (value && active && value->peers.count(active->handle)) receive(value, active, message);
            });
        }, &error);
    if (error) { xpc_release(error); error = nullptr; }
    if (!service->listener) { os_log_error(OS_LOG_DEFAULT, "Spaces pairing listener: creation failed"); return nullptr; }
    service->requirement = xpc_peer_requirement_create_team_identity(macIdentifier, &error);
    if (error) { xpc_release(error); error = nullptr; }
    if (!service->requirement) { os_log_error(OS_LOG_DEFAULT, "Spaces pairing listener: peer requirement unavailable"); return nullptr; }
    xpc_listener_set_peer_requirement(service->listener, service->requirement);
    bool active = xpc_listener_activate(service->listener, &error);
    if (error) xpc_release(error);
    if (!active) { os_log_error(OS_LOG_DEFAULT, "Spaces pairing listener: activation failed"); return nullptr; }
    return new PairingServiceOwner(service);
}

extern "C" void spaces_pairing_service_reply(void *opaque, uint64_t handle, uint64_t request,
                                              const uint8_t *payload, size_t length) {
    if (!opaque) return;
    auto service = *static_cast<PairingServiceOwner *>(opaque);
    if (service->closing.load() || length > 65535 || (length && !payload)) return;
    std::vector<uint8_t> copy;
    if (length) copy.assign(payload, payload + length);
    dispatch_async(service->queue, ^{
        if (service->closing.load()) return;
        auto found = service->peers.find(handle);
        if (found == service->peers.end()) return;
        auto peer = found->second;
        if (!peer->reply || peer->replyKind != Peer::ReplyKind::qr || peer->request != request) return;
        xpc_object_t reply = peer->reply; peer->reply = nullptr;
        bool sent = sendReply(peer, reply, copy.empty() ? nullptr : copy.data(), copy.size());
        xpc_release(reply);
        if (!sent || copy.empty()) closePeer(service, handle);
    });
}

extern "C" void spaces_pairing_service_reply_transcript(void *opaque, uint64_t handle, uint64_t request,
    const uint8_t *payload, size_t length, bool success) {
    if (!opaque || length > 16384 || (length && !payload)) return;
    auto service = *static_cast<PairingServiceOwner *>(opaque);
    std::vector<uint8_t> copy;
    if (length) copy.assign(payload, payload + length);
    dispatch_async(service->queue, ^{
        if (service->closing.load()) return;
        auto found = service->peers.find(handle);
        if (found == service->peers.end()) return;
        auto peer = found->second;
        if (!peer->reply || peer->replyKind != Peer::ReplyKind::transcript || peer->request != request) return;
        xpc_object_t reply = peer->reply; peer->reply = nullptr;
        bool sent = sendTranscriptReply(peer, reply, copy.empty() ? nullptr : copy.data(), copy.size(), success);
        xpc_release(reply);
        if (!sent || !success) closePeer(service, handle);
    });
}

extern "C" void spaces_pairing_service_reply_approval(void *opaque, uint64_t handle, uint64_t request, bool success) {
    if (!opaque) return;
    auto service = *static_cast<PairingServiceOwner *>(opaque);
    dispatch_async(service->queue, ^{
        if (service->closing.load()) return;
        auto found = service->peers.find(handle);
        if (found == service->peers.end()) return;
        auto peer = found->second;
        if (!peer->reply || peer->replyKind != Peer::ReplyKind::approval || peer->request != request) return;
        xpc_object_t reply = peer->reply; peer->reply = nullptr;
        xpc_dictionary_set_bool(reply, "success", success);
        xpc_rich_error_t error = xpc_session_send_message(peer->session, reply);
        if (error) xpc_release(error);
        xpc_release(reply);
        closePeer(service, handle);
    });
}

extern "C" void spaces_pairing_service_stop(void *opaque) {
    if (!opaque) return;
    auto service = *static_cast<PairingServiceOwner *>(opaque);
    delete static_cast<PairingServiceOwner *>(opaque);
    if (service->closing.exchange(true)) return;
    dispatch_async(service->queue, ^{
        while (!service->peers.empty()) closePeer(service, service->peers.begin()->first);
        if (service->listener) { xpc_listener_cancel(service->listener); xpc_release(service->listener); service->listener = nullptr; }
    });
}

#if DEBUG
namespace {
struct LifetimeCounter {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    std::atomic_uint releases{0};
    std::atomic_bool queuedWork{false};
    ~LifetimeCounter() { dispatch_release(done); }
};
void releaseLifetime(void *opaque) {
    auto counter = *static_cast<std::shared_ptr<LifetimeCounter> *>(opaque);
    delete static_cast<std::shared_ptr<LifetimeCounter> *>(opaque);
    counter->releases.fetch_add(1);
    dispatch_semaphore_signal(counter->done);
}
}
extern "C" bool spaces_pairing_service_lifetime_for_testing(void) {
    auto counter = std::make_shared<LifetimeCounter>();
    auto service = std::make_shared<Service>(nullptr, nullptr, nullptr, nullptr, releaseLifetime,
        new std::shared_ptr<LifetimeCounter>(counter));
    dispatch_async(service->queue, ^{ counter->queuedWork.store(true); });
    spaces_pairing_service_stop(new PairingServiceOwner(service));
    service.reset();
    bool completed = dispatch_semaphore_wait(counter->done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0;
    return completed && counter->queuedWork.load() && counter->releases.load() == 1;
}
#endif
