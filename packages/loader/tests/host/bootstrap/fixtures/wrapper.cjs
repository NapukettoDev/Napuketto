const { appendFileSync } = require("node:fs");

const trace = (step) => appendFileSync(process.env.HOST_TEST_TRACE, `${step}\n`);
const noop = () => undefined;
const failure = process.env.HOST_TEST_FAIL;
let initListener;
let ready = false;
let o3 = false;
let msgListener;

function listeners(name) {
    return {
        [`addKernel${name}Listener`](listener) {
            trace(`add:${name}`);
            if (process.env.HOST_TEST_FAIL === "register" && name === "Buddy") {
                throw new Error("synthetic listener failure");
            }
            if (name === "Group") {
                listener.onGroupListUpdate(0, [
                    {
                        groupCode: "10001",
                        groupName: "fixture group",
                        memberCount: 1,
                        maxMember: 100,
                    },
                ]);
            }
            if (name === "Msg") msgListener = listener;
            return 1;
        },
        [`removeKernel${name}Listener`]() {
            trace(`remove:${name}`);
        },
    };
}

const msg = {
    ...listeners("Msg"),
    sendMsg: noop,
    recallMsg: noop,
    getMsgs: noop,
    getMsgsByMsgId: noop,
    async setStatus() {
        trace("online");
        msgListener?.onRecvMsg([
            {
                msgId: "8000000001",
                msgSeq: "1",
                msgTime: String(Math.floor(Date.now() / 1000)),
                chatType: 2,
                peerUid: "10001",
                senderUid: "u_fixture_sender",
                senderUin: "10002",
                sendNickName: "fixture sender",
                elements: [{ elementType: 1, textElement: { content: "first push" } }],
            },
        ]);
        return { result: 0 };
    },
};
const group = {
    ...listeners("Group"),
    async getGroupList() {
        trace("group.list");
        return { result: 0, errMsg: "" };
    },
    getGroupDetailInfo: noop,
    getAllMemberList() {
        trace("group.members");
        throw new Error("synthetic: single member lookup should suffice");
    },
    async getMemberInfo(groupCode, [uid]) {
        trace(`group.member:${groupCode}:${uid}`);
        return { result: 0, infos: new Map([[uid, { uid, uin: "10002", role: 3 }]]) };
    },
    getSingleScreenNotifies: noop,
    operateSysNotify: noop,
    kickMemberV2: noop,
};
const buddy = { ...listeners("Buddy"), getBuddyListFromCache: noop, getBuddyNick: noop };
const recent = {
    ...listeners("RecentContact"),
    getRecentContactList: noop,
    getRecentContactInfos: noop,
};

const session = {
    init(_config, _depends, _dispatcher, listener) {
        trace("session.init");
        initListener = listener;
    },
    getMsgService: () => (ready || failure === "start" ? msg : null),
    getGroupService: () => group,
    getBuddyService: () => buddy,
    getRecentContactService: () => recent,
    getTicketService: () => ({ forceFetchClientKey: noop }),
    getRichMediaService: () => ({ getGroupFileList: noop }),
    getFlashTransferService: () => ({
        createFlashTransferUploadTask: noop,
        addFileSetUploadListener: noop,
        sendFlashTransferMsg: noop,
    }),
    getProfileService: () => ({ getUserDetailInfo: noop, getUserDetailInfoByUin: noop }),
    getProfileLikeService: () => ({ setBuddyProfileLike: noop }),
};
const startup = {
    start() {
        trace("startup.start");
        if (!initListener) throw new Error("session.init must run first");
        if (failure === "start") throw new Error("synthetic start failure");
        if (failure === "init") {
            initListener.onOpentelemetryInit({ is_init: true, is_report: false });
            setImmediate(() => initListener.onSessionInitComplete(1));
            return;
        }
        ready = true;
        initListener.onSessionInitComplete(0);
    },
};
const login = {
    ...listeners("Login"),
    addKernelLoginListener(listener) {
        trace("add:Login");
        this.listener = listener;
        return 1;
    },
    initConfig() {
        trace("login.initConfig");
    },
    async getLoginList() {
        trace("login.list");
        if (!o3) throw new Error("O3 listener is required");
        return {
            result: 0,
            LocalLoginInfoList:
                failure === "no-history"
                    ? []
                    : [{ uin: "10000", uid: "synthetic", nickName: "fixture" }],
        };
    },
    getMsfStatus: () => 3,
    async quickLoginWithUin() {
        trace("login.quick");
        if (failure === "pending-login") await Promise.withResolvers().promise;
        if (failure === "network") {
            return { result: "1006511", loginErrorInfo: { errMsg: "1006511" } };
        }
        return { result: "0", loginErrorInfo: { errMsg: "" } };
    },
    getQRCodePicture() {
        trace("login.qr");
        this.listener.onQRCodeGetPicture({
            pngBase64QrcodeData: "YQ==",
            qrcodeUrl: "https://example.test/qr",
        });
        this.listener.onQRCodeLoginSucceed({
            uin: process.env.HOST_TEST_QR_UIN,
            uid: "synthetic",
            nick: "fixture",
        });
        return true;
    },
};

function connect() {
    trace("login.connect");
}

if (process.env.NAPUKETTO_QR_ONLY === "1" || failure === "no-history") {
    login.connect = connect;
}

Object.defineProperty(globalThis, "hostTestWrapper", {
    get() {
        trace("dlopen");
        return {
            NodeIO3MiscService:
                process.env.HOST_TEST_FAIL === "o3"
                    ? undefined
                    : {
                          get: () => ({
                              addO3MiscListener(listener) {
                                  trace("add:O3");
                                  listener.getOnAmgomDataPiece();
                                  o3 = true;
                              },
                          }),
                      },
            NodeIQQNTWrapperEngine: {
                get: () => ({ initWithDeskTopConfig: () => trace("engine.init") }),
            },
            NodeIQQNTStartupSessionWrapper: {
                create() {
                    trace("startup.create");
                    return startup;
                },
            },
            NodeIQQNTWrapperSession: {
                getNTWrapperSession() {
                    trace("session.get");
                    return session;
                },
            },
            NodeIKernelLoginService: { get: () => login },
        };
    },
});

if (!process.env.HOST_TEST_REAL_DLOPEN) {
    const load = process.dlopen;
    process.dlopen = (target, filename, flags) => {
        if (filename === process.env.NAPUKETTO_WRAPPER_PATH) {
            target.exports = globalThis.hostTestWrapper;
            return;
        }
        return load(target, filename, flags);
    };
}
