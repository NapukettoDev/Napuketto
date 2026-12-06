import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
    type BuddyCategory,
    type BuddyListEntry,
    type BuddyReq,
    ChatType,
    type FlashTransferUploadListener,
    type GeneralCallResult,
    type Group,
    type GroupFileItemInfo,
    type GroupListener,
    GroupListUpdateType,
    type GroupMember,
    type GroupNotify,
    hasFunctionProp,
    isRecord,
    type LoginListener,
    type LoginResult,
    type MsgListener,
    type NodeIKernelBuddyService,
    type NodeIKernelGroupService,
    type NodeIKernelLoginService,
    type NodeIKernelMsgService,
    type NodeIKernelProfileLikeService,
    type NodeIKernelProfileService,
    type NodeIKernelRecentContactService,
    type NodeIKernelRichMediaService,
    type NodeIKernelTicketService,
    type NodeIQQNTWrapperSession,
    type NodeQQNTWrapperUtil,
    type NTEventChannel,
    type Peer,
    type RawMessage,
    type RecentContact,
    type RichMediaApi,
    type SendMessageElement,
    type UserDetailInfoByUin,
    type WrapperNodeApi,
} from "@napuketto/kernel";
import type { FlightRecorder } from "./flight-recorder.js";

export interface FakeNativeOptions {
    coldCache?: boolean;
    sendResult?: number;
    sendStatus?: 0 | 2 | 3;
    omitSelfUidLookup?: boolean;
    login?: LoginResult;
}

interface NativeUtil extends NodeQQNTWrapperUtil {
    copyFile(src: string, dst: string): void;
}

interface FakeWrapperExports extends WrapperNodeApi {
    NodeQQNTWrapperUtil: {
        new (): NativeUtil;
        get(): NativeUtil;
    };
}

interface NativeServices {
    msg: NodeIKernelMsgService;
    group: NodeIKernelGroupService;
    buddy: NodeIKernelBuddyService;
    recentContact: NodeIKernelRecentContactService;
    ticket: NodeIKernelTicketService;
    richMedia: NodeIKernelRichMediaService;
    flashTransfer: NonNullable<ReturnType<NodeIQQNTWrapperSession["getFlashTransferService"]>>;
    profile: NodeIKernelProfileService;
    profileLike: NodeIKernelProfileLikeService;
    session: NodeIQQNTWrapperSession;
    login: NodeIKernelLoginService;
    util: NativeUtil;
}

type NativeScope = keyof NativeServices;
type NativeMethod = {
    [Scope in NativeScope]: `${Scope}.${keyof NativeServices[Scope] & string}`;
}[NativeScope];
type NativeHandler<Method extends NativeMethod> =
    Method extends `${infer Scope extends NativeScope}.${infer Name}`
        ? Name extends keyof NativeServices[Scope]
            ? NonNullable<NativeServices[Scope][Name]>
            : never
        : never;

interface NativeCall {
    method: string;
    args: readonly unknown[];
}

type ChannelListeners<Channel> =
    Channel extends NTEventChannel<infer Listeners, infer _Name> ? Listeners : never;
type RichMediaListeners = ChannelListeners<
    NonNullable<ConstructorParameters<typeof RichMediaApi>[1]>
>;
type GroupFileUpdate = Parameters<RichMediaListeners["onGroupFileInfoUpdate"]>[0];
type RichMediaUploadUpdate = Parameters<RichMediaListeners["onRichMediaUploadComplete"]>[0];

const success = (): GeneralCallResult => ({ result: 0, errMsg: "" });

function unsupported(): never {
    throw new Error("Fake native method requires an interceptor");
}

export class FakeNativeDriver {
    readonly groups = new Map<string, Group>();
    readonly groupMembers = new Map<string, Map<string, GroupMember>>();
    readonly buddies = new Map<string, BuddyListEntry>();
    readonly messages = new Map<string, RawMessage>();
    readonly groupFiles = new Map<string, Map<string, GroupFileItemInfo>>();
    readonly profiles = new Map<string, UserDetailInfoByUin>();
    readonly recentContacts = new Map<string, RecentContact>();
    readonly buddyRequests = new Map<string, BuddyReq>();
    readonly calls: NativeCall[] = [];
    readonly options: FakeNativeOptions;
    readonly login: LoginResult;
    readonly qqDataDir: string;
    readonly session: NodeIQQNTWrapperSession;
    readonly loginService: NodeIKernelLoginService;
    readonly wrapperExports: FakeWrapperExports;

    private readonly recorder: FlightRecorder;
    private readonly interceptors = new Map<string, NativeHandler<NativeMethod>>();
    private readonly listeners = new Map<number, { service: NativeScope; listener: unknown }>();
    private readonly uploadListeners = new Set<FlashTransferUploadListener>();
    private readonly groupNotifies = new Map<boolean, Map<string, GroupNotify>>();
    private readonly memberScenes = new Map<string, string>();
    private listenerId = 0;
    private messageId = 0;
    private requestId = 0;

    constructor(tmpDir: string, recorder: FlightRecorder, options: FakeNativeOptions = {}) {
        this.recorder = recorder;
        this.options = { ...options };
        this.login = {
            ...(options.login ?? { uin: "10000", uid: "u_fake_self", nick: "Fake Native" }),
        };
        this.qqDataDir = join(tmpDir, "qq-data");
        mkdirSync(this.qqDataDir, { recursive: true });

        const driver = this;
        const msg = this.track("msg", this.createMsgService());
        const group = this.track("group", this.createGroupService());
        const buddy = this.track("buddy", this.createBuddyService());
        const richMedia = this.track("richMedia", this.createRichMediaService());
        const recentContact = this.track("recentContact", {
            addKernelRecentContactListener: (listener) =>
                this.addListener("recentContact", listener),
            removeKernelRecentContactListener: (id) => this.removeListener("recentContact", id),
            getRecentContactList: async () => success(),
            getRecentContactInfos: async () => ({
                ...success(),
                relation: [...this.recentContacts.values()],
            }),
        });
        const ticket = this.track("ticket", {
            addKernelTicketListener: (listener) => this.addListener("ticket", listener),
            removeKernelTicketListener: (id) => this.removeListener("ticket", id),
            forceFetchClientKey: async () => ({
                ...success(),
                clientKey: "fake-client-key",
                keyIndex: "0",
                url: "",
                expireTime: "0",
            }),
            isNull: () => false,
        });
        const profile = this.track("profile", this.createProfileService());
        const profileLike = this.track("profileLike", {
            addKernelProfileLikeListener: (listener) => this.addListener("profileLike", listener),
            removeKernelProfileLikeListener: (id) => this.removeListener("profileLike", id),
            setBuddyProfileLike: async ({ doLikeCount }) => ({
                ...success(),
                succCounts: doLikeCount,
            }),
            isNull: () => false,
        });
        const flashTransfer = this.track("flashTransfer", {
            addFileSetUploadListener: (listener) => {
                this.uploadListeners.add(listener);
            },
            removeFileSetUploadListener: (listener) => {
                this.uploadListeners.delete(listener);
            },
            createFlashTransferUploadTask: unsupported,
            sendFlashTransferMsg: async () => success(),
        });

        class Session implements NodeIQQNTWrapperSession {
            static get = () => driver.session;
            static getNTWrapperSession = () => driver.session;
            static create = () => driver.session;

            init: NodeIQQNTWrapperSession["init"] = (_config, _depends, _dispatcher, listener) => {
                queueMicrotask(() => listener.onSessionInitComplete?.(0));
            };
            startNT = unsupported;
            close = unsupported;
            offLine = () => driver.emitLoginOffline();
            disableIpDirect = unsupported;
            updateTicket = unsupported;
            getAccountPath = () => driver.qqDataDir;
            getMsgService = () => msg;
            getGroupService = () => group;
            getBuddyService = () => buddy;
            getRecentContactService = () => recentContact;
            getTicketService = () => ticket;
            getRichMediaService = () => richMedia;
            getFlashTransferService = () => flashTransfer;
            getProfileService = () => profile;
            getProfileLikeService = () => profileLike;
            getTipOffService = unsupported;
            getNodeMiscService = unsupported;
            getSearchService = unsupported;
            getUnitedConfigService = unsupported;
        }

        class Login implements NodeIKernelLoginService {
            static get = () => driver.loginService;
            get = () => driver.loginService;

            addKernelLoginListener = (listener: unknown) => driver.addListener("login", listener);
            removeKernelLoginListener = (id: number) => driver.removeListener("login", id);
            initConfig = () => undefined;
            connect = () => undefined;
            getLoginList = async () => ({
                result: 0,
                LocalLoginInfoList: [
                    {
                        uin: driver.login.uin,
                        uid: driver.login.uid,
                        nickName: driver.login.nick,
                    },
                ],
            });
            quickLoginWithUin = async (uin: string) => {
                const found = uin === driver.login.uin;
                return {
                    result: found ? "0" : "1",
                    loginErrorInfo: { errMsg: found ? "" : "Unknown account" },
                };
            };
            getQRCodePicture = () => false;
            getMsfStatus = () => 3;
        }

        class Util implements NativeUtil {
            static get = (): NativeUtil => util;

            get = (): NativeUtil => util;
            getNTUserDataInfoConfig = () => driver.qqDataDir;
            getFileSize = async (path: string) => (await stat(path)).size;
            fileIsExist = (path: string) => existsSync(path);
            makeDirByPath = (path: string) => mkdirSync(path, { recursive: true });
            copyFile = (src: string, dst: string) => {
                mkdirSync(dirname(dst), { recursive: true });
                copyFileSync(src, dst);
            };
        }

        this.session = this.track("session", new Session());
        this.loginService = this.track("login", new Login());
        const util = this.track("util", new Util());
        this.wrapperExports = {
            NodeIQQNTWrapperSession: Session,
            NodeIKernelLoginService: Login,
            NodeQQNTWrapperUtil: Util,
            NodeIO3MiscService: { get: unsupported, addO3MiscListener: unsupported },
            NodeIQQNTWrapperEngine: class {
                static get = unsupported;
                initWithDeskTopConfig = unsupported;
                initWithMobileConfig = unsupported;
                initLog = unsupported;
                setLogLevel = unsupported;
                onSendSSOReply = unsupported;
            },
            NodeIQQNTStartupSessionWrapper: class {
                static create = unsupported;
                create = unsupported;
                start = unsupported;
                stop = unsupported;
                createWithModuleList = unsupported;
                getSessionIdList = unsupported;
            },
        };
    }

    intercept<Method extends NativeMethod>(
        method: Method,
        handler: NativeHandler<NoInfer<Method>>,
    ): () => void {
        this.interceptors.set(method, handler);
        return () => {
            if (this.interceptors.get(method) === handler) this.interceptors.delete(method);
        };
    }

    activeListenerCount(): number {
        return this.listeners.size + this.uploadListeners.size;
    }

    emitRecvMsg(...[messages]: Parameters<MsgListener["onRecvMsg"]>): void {
        for (const message of messages) this.messages.set(message.msgId, message);
        this.emitRawRecvMsg(messages);
    }

    emitRawRecvMsg(messages: readonly unknown[]): void {
        this.emit("msg", "onRecvMsg", messages);
    }

    emitMsgInfoListUpdate(messages: RawMessage[]): void {
        for (const message of messages) {
            if (message.sendStatus !== 0 && message.sendStatus !== 1)
                this.messages.set(message.msgId, message);
        }
        this.emit("msg", "onMsgInfoListUpdate", messages);
    }

    emitGroupNotify(doubt: boolean, notifies: GroupNotify[]): void {
        const stored = this.groupNotifies.get(doubt) ?? new Map<string, GroupNotify>();
        for (const notify of notifies) stored.set(notify.seq, notify);
        this.groupNotifies.set(doubt, stored);
        this.emit("group", "onGroupNotifiesUpdated", doubt, notifies);
    }

    emitGroupFileInfoUpdate(update: GroupFileUpdate): void {
        this.emit("msg", "onGroupFileInfoUpdate", update);
    }

    emitRichMediaUploadComplete(update: RichMediaUploadUpdate): void {
        this.emit("msg", "onRichMediaUploadComplete", update);
    }

    emitBuddyReq(request: BuddyReq): void {
        this.buddyRequests.set(request.friendUid, request);
        this.emit("buddy", "onBuddyReqChange", [request]);
    }

    emitLoginOffline(...args: Parameters<LoginListener["onLoginDisConnected"]>): void {
        this.emit("login", "onLoginDisConnected", ...args);
    }

    private track<Scope extends NativeScope>(
        service: Scope,
        implementation: NativeServices[Scope],
    ): NativeServices[Scope] {
        return new Proxy(implementation, {
            get: (target, key, receiver) => {
                const member: unknown = Reflect.get(target, key, receiver);
                if (typeof key !== "string" || typeof member !== "function") return member;
                const method = `${service}.${key}`;
                return (...args: unknown[]): unknown => {
                    this.calls.push({ method, args });
                    this.recorder.record("native", method, args);
                    const handler = this.interceptors.get(method);
                    if (handler === undefined && member === unsupported) {
                        throw new Error(`Fake native method ${method} requires an interceptor`);
                    }
                    return Reflect.apply(handler ?? member, receiver, args);
                };
            },
        });
    }

    private addListener(service: NativeScope, listener: unknown): number {
        if (!isRecord(listener)) throw new TypeError("Native listener must be an object");
        const id = ++this.listenerId;
        this.listeners.set(id, { service, listener });
        return id;
    }

    private removeListener(service: NativeScope, id: number): void {
        if (this.listeners.get(id)?.service === service) this.listeners.delete(id);
    }

    private emit(service: NativeScope, event: string, ...args: unknown[]): void {
        this.recorder.record("native", `${service}.${event}`, args);
        for (const { service: owner, listener } of [...this.listeners.values()]) {
            if (service === owner && hasFunctionProp(listener, event)) {
                const handler = listener[event];
                handler?.apply(listener, args);
            }
        }
    }

    private createMsgService(): NodeIKernelMsgService {
        return {
            addKernelMsgListener: (listener) => this.addListener("msg", listener),
            removeKernelMsgListener: (id) => this.removeListener("msg", id),
            generateMsgUniqueId: (chatType, time) => `${chatType}:${time}`,
            sendMsg: async (id, peer, elements) => {
                const status = this.options.sendStatus ?? 2;
                const message = this.sentMessage(peer, elements, status, id);
                queueMicrotask(() => this.emitMsgInfoListUpdate([message]));
                const result = this.options.sendResult ?? 0;
                return { result, errMsg: result === 0 ? "" : "Fake send result" };
            },
            recallMsg: async (peer, ids) => {
                for (const id of ids) {
                    const message = this.messages.get(id);
                    if (message !== undefined && this.matchesPeer(peer, message))
                        this.messages.delete(id);
                }
                return success();
            },
            getMsgs: async (peer, id, count, queryOrder) => {
                const messages = [...this.messages.values()].filter((message) =>
                    this.matchesPeer(peer, message),
                );
                if (!queryOrder) messages.reverse();
                const index = Math.max(
                    messages.findIndex((message) => message.msgId === id),
                    0,
                );
                return { ...success(), msgList: messages.slice(index, index + count) };
            },
            getMsgsByMsgId: async (peer, ids) => ({
                ...success(),
                msgList: ids.flatMap((id) => {
                    const message = this.messages.get(id);
                    return message !== undefined && this.matchesPeer(peer, message)
                        ? [message]
                        : [];
                }),
            }),
            getRichMediaFilePathForGuild: ({ elementType, downloadType, md5HexStr, fileName }) =>
                join(
                    this.qqDataDir,
                    "media",
                    String(elementType),
                    String(downloadType),
                    basename(md5HexStr),
                    basename(fileName),
                ),
            setStatus: async () => success(),
            setMsgRead: async () => success(),
            setMsgEmojiLikes: unsupported,
            downloadRichMedia: unsupported,
            translatePtt2Text: unsupported,
            sendShowInputStatusReq: unsupported,
            buildMultiForwardMsg: unsupported,
            getMultiMsg: unsupported,
            forwardMsg: unsupported,
            sendNudge: unsupported,
            setContactLocalTop: async (peer, isTop) => {
                this.recentContacts.set(peer.peerUid, { ...peer, isTop, topFlag: Number(isTop) });
                return success();
            },
            queryFavEmojiByDesc: async () => ({ ...success(), emojiInfoList: [] }),
        };
    }

    private matchesPeer(peer: Peer, message: RawMessage): boolean {
        return peer.chatType === message.chatType && peer.peerUid === message.peerUid;
    }

    private sentMessage(
        peer: Peer,
        elements: SendMessageElement[],
        status: number,
        id: string,
    ): RawMessage {
        const seq = ++this.messageId;
        const msgId = id === "0" ? String(1_000_000_000_000 + seq) : id;
        return {
            msgId,
            msgSeq: status === 3 ? "0" : String(seq),
            msgTime: String(Math.floor(Date.now() / 1000)),
            msgType: 2,
            chatType: peer.chatType,
            peerUid: peer.peerUid,
            peerUin:
                peer.chatType === ChatType.GROUP ? peer.peerUid : (this.uinOf(peer.peerUid) ?? ""),
            peerName: this.groups.get(peer.peerUid)?.groupName ?? "",
            senderUid: this.login.uid,
            senderUin: this.login.uin,
            sendNickName: this.login.nick,
            guildId: peer.guildId ?? "",
            sendType: 2,
            sendStatus: status,
            elements: elements.map((element, index) => ({
                ...element,
                elementId: element.elementId || String(index + 1),
            })),
        };
    }

    private createGroupService(): NodeIKernelGroupService {
        return {
            addKernelGroupListener: (listener) => this.addListener("group", listener),
            removeKernelGroupListener: (id) => this.removeListener("group", id),
            getGroupList: async (force) => {
                if (force || !this.options.coldCache) {
                    const groups = [...this.groups.values()];
                    queueMicrotask(() => {
                        this.emit("group", "onGroupListUpdate", GroupListUpdateType.ALL, groups);
                        this.emit("group", "onGroupListInited", groups.length === 0);
                    });
                }
                return success();
            },
            getGroupDetailInfo: async (code) => {
                const group = this.groups.get(code);
                if (group === undefined) return { result: 1, errMsg: "Unknown group" };
                const details = {
                    groupCode: code,
                    groupName: group.groupName,
                    memberNum: group.memberCount,
                    maxMemberNum: group.maxMember,
                } satisfies Parameters<GroupListener["onGroupDetailInfoChange"]>[0];
                queueMicrotask(() => this.emit("group", "onGroupDetailInfoChange", details));
                return success();
            },
            getAllMemberList: async (code) => this.memberPage(code, 0, Infinity),
            createMemberListScene: (code) => {
                const scene = String(++this.requestId);
                this.memberScenes.set(scene, code);
                return scene;
            },
            getNextMemberList: async (scene, cursor, count) =>
                this.memberPage(this.memberScenes.get(scene) ?? "", cursor.index + 1, count),
            destroyMemberListScene: (scene) => {
                this.memberScenes.delete(scene);
            },
            getMemberInfo: async (code, uids) => ({
                ...success(),
                infos: new Map(
                    [...(this.groupMembers.get(code) ?? [])].filter(([uid]) => uids.includes(uid)),
                ),
            }),
            getUidByUins: async (uins) => ({
                errCode: 0,
                errMsg: "",
                uids: this.mapIdentities(uins, (uin) => this.uidOf(uin)),
            }),
            getUinByUids: async (uids) => ({
                errCode: 0,
                errMsg: "",
                uins: this.mapIdentities(uids, (uid) => this.uinOf(uid)),
            }),
            getSingleScreenNotifies: async (doubt, _start, count) => ({
                ...success(),
                notifies: [...(this.groupNotifies.get(doubt)?.values() ?? [])].slice(0, count),
            }),
            operateSysNotify: async (doubt, { targetMsg }) => {
                this.groupNotifies.get(doubt)?.delete(targetMsg.seq);
            },
            kickMemberV2: unsupported,
            setMemberShutUp: unsupported,
            setGroupShutUp: unsupported,
            modifyMemberRole: unsupported,
            modifyMemberCardName: unsupported,
            modifyGroupName: async (code, name) => {
                const group = this.groups.get(code);
                if (group === undefined) return { result: 1, errMsg: "Unknown group" };
                group.groupName = name;
                this.emit("group", "onGroupListUpdate", GroupListUpdateType.PARTIAL, [group]);
                return success();
            },
            quitGroupV2: unsupported,
            addGroupEssence: unsupported,
            removeGroupEssence: unsupported,
            getGroupRemainAtTimes: unsupported,
            getGroupShutUpMemberList: async (code) => ({
                ...success(),
                memberList: [...(this.groupMembers.get(code)?.values() ?? [])].filter(
                    (member) => (member.shutUpTime ?? 0) > 0,
                ),
            }),
            getGroupBulletin: async () => ({ ...success(), bulletins: [] }),
            publishGroupBulletin: unsupported,
            uploadGroupBulletinPic: unsupported,
            deleteGroupBulletin: unsupported,
            setIdentityTitleInfo: unsupported,
            setHeader: unsupported,
        };
    }

    private memberPage(
        code: string,
        start: number,
        count: number,
    ): Awaited<ReturnType<NodeIKernelGroupService["getAllMemberList"]>> {
        const members = [...(this.groupMembers.get(code) ?? [])];
        const page = members.slice(start, start + count);
        return {
            errCode: 0,
            errMsg: "",
            result: {
                ids: page.map(([uid], index) => ({ uid, index: start + index })),
                infos: new Map(page),
                finish: start + page.length >= members.length,
                hasRobot: page.some(([, member]) => member.isRobot === true),
            },
        };
    }

    private createBuddyService(): NodeIKernelBuddyService {
        return {
            addKernelBuddyListener: (listener) => this.addListener("buddy", listener),
            removeKernelBuddyListener: (id) => this.removeListener("buddy", id),
            getBuddyListV2: async () => {
                const data = this.buddyCategories();
                queueMicrotask(() => this.emit("buddy", "onBuddyListChange", data));
                return { ...success(), data };
            },
            getBuddyListFromCache: async () =>
                this.options.coldCache ? [] : this.buddyCategories(),
            getBuddyNick: (uids) =>
                this.mapIdentities(uids, (uid) => this.buddies.get(uid)?.coreInfo?.nick),
            getBuddyRemark: (uids) =>
                this.mapIdentities(uids, (uid) => this.buddies.get(uid)?.coreInfo?.remark),
            isBuddy: (uid) => this.buddies.has(uid),
            getBuddyReq: async () => ({
                ...success(),
                buddyReqs: [...this.buddyRequests.values()],
            }),
            approvalFriendRequest: async ({ friendUid, reqTime }) => {
                if (this.buddyRequests.get(friendUid)?.reqTime === reqTime)
                    this.buddyRequests.delete(friendUid);
            },
            setBuddyRemark: ({ uid, remark }) => {
                const buddy = this.buddies.get(uid);
                if (buddy?.coreInfo !== undefined) buddy.coreInfo.remark = remark;
            },
            delBuddy: async ({ friendUid }) => {
                this.buddies.delete(friendUid);
                this.emit("buddy", "onBuddyListChange", this.buddyCategories());
                return success();
            },
            getDoubtBuddyReq: async () => ({ ...success(), doubtList: [] }),
            approvalDoubtBuddyReq: unsupported,
        };
    }

    private buddyCategories(): BuddyCategory[] {
        const buddyList = [...this.buddies.values()];
        return [
            {
                categoryId: 0,
                categorySortId: 0,
                categroyName: "Friends",
                categroyMbCount: buddyList.length,
                onlineCount: 0,
                buddyList,
            },
        ];
    }

    private mapIdentities(
        ids: string[],
        find: (id: string) => string | undefined,
    ): Map<string, string> {
        const map = new Map<string, string>();
        for (const id of ids) {
            const value = find(id);
            if (value !== undefined) map.set(id, value);
        }
        return map;
    }

    private uidOf(uin: string): string | undefined {
        if (uin === this.login.uin)
            return this.options.omitSelfUidLookup ? undefined : this.login.uid;
        for (const buddy of this.buddies.values()) {
            if ((buddy.uin ?? buddy.coreInfo?.uin) === uin) return buddy.uid;
        }
        for (const members of this.groupMembers.values()) {
            for (const member of members.values()) {
                if (member.uin === uin) return member.uid;
            }
        }
        return this.profileByUin(uin)?.detail?.uid;
    }

    private uinOf(uid: string): string | undefined {
        if (uid === this.login.uid) return this.login.uin;
        const buddy = this.buddies.get(uid);
        for (const members of this.groupMembers.values()) {
            const member = members.get(uid);
            if (member !== undefined) return member.uin;
        }
        return buddy?.uin ?? buddy?.coreInfo?.uin ?? this.profiles.get(uid)?.detail?.uin;
    }

    private profileByUin(uin: string): UserDetailInfoByUin | undefined {
        return [...this.profiles.values()].find((profile) => profile.detail?.uin === uin);
    }

    private createProfileService(): NodeIKernelProfileService {
        const selfProfile = (): UserDetailInfoByUin => ({
            detail: {
                ...this.profiles.get(this.login.uid)?.detail,
                uin: this.login.uin,
                ...(this.options.omitSelfUidLookup ? {} : { uid: this.login.uid }),
                simpleInfo: { coreInfo: { nick: this.login.nick } },
            },
        });
        return {
            addKernelProfileListener: (listener) => this.addListener("profile", listener),
            removeKernelProfileListener: (id) => this.removeListener("profile", id),
            setLongNick: unsupported,
            setNickName: async (name) => {
                this.login.nick = name;
                return success();
            },
            setHeader: unsupported,
            getUserDetailInfoByUin: async (uin) => {
                if (uin !== this.login.uin) return this.profileByUin(uin) ?? {};
                return this.options.omitSelfUidLookup ? { detail: { uin } } : selfProfile();
            },
            getUserDetailInfo: async (uid) => {
                if (uid !== this.login.uid) return this.profiles.get(uid) ?? {};
                return selfProfile();
            },
            isNull: () => false,
        };
    }

    private createRichMediaService(): NodeIKernelRichMediaService {
        return {
            translateEnWordToZn: unsupported,
            getGroupFileList: (groupCode, params) => {
                const reqId = ++this.requestId;
                const files = [...(this.groupFiles.get(groupCode)?.values() ?? [])].filter(
                    (file) => (file.parentFolderId ?? file.parent ?? "/") === params.folderId,
                );
                const page = files.slice(params.startIndex, params.startIndex + params.fileCount);
                const nextIndex = params.startIndex + page.length;
                queueMicrotask(() =>
                    this.emitGroupFileInfoUpdate({
                        reqId,
                        retCode: 0,
                        retMsg: "",
                        clientWording: "",
                        item: page.map((fileInfo) => ({ fileInfo, folderInfo: null })),
                        allFileCount: files.length,
                        isEnd: nextIndex >= files.length,
                        nextIndex,
                    }),
                );
                return reqId;
            },
            getGroupSpace: async () => ({
                ...success(),
                groupSpaceResult: {
                    retCode: 0,
                    retMsg: "",
                    clientWording: "",
                    totalSpace: "0",
                    usedSpace: "0",
                    allUpload: true,
                },
            }),
            onlyUploadFile: unsupported,
            createGroupFolder: unsupported,
            deleteGroupFile: async (code, _params, ids) => {
                for (const id of ids) this.groupFiles.get(code)?.delete(id);
                return success();
            },
            deleteGroupFolder: unsupported,
            renameGroupFile: unsupported,
            renameGroupFolder: unsupported,
            moveGroupFile: unsupported,
            transGroupFile: unsupported,
            batchGetGroupFileCount: async (groupCodes) => ({
                ...success(),
                groupCodes,
                groupFileCounts: groupCodes.map((code) => this.groupFiles.get(code)?.size ?? 0),
            }),
            isNull: () => false,
        };
    }
}
