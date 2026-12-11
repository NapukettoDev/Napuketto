import { KernelError } from "../../infra/index.js";

export type LoginFailureReason =
    | "LOGIN_NO_HISTORY"
    | "LOGIN_NETWORK"
    | "LOGIN_CANCELLED"
    | "LOGIN_REJECTED"
    | "LOGIN_VERIFICATION_REQUIRED"
    | "LOGIN_TIMEOUT"
    | "SESSION_START_FAILED";

export class LoginFailure extends KernelError {
    readonly reason: LoginFailureReason;

    constructor(reason: LoginFailureReason, message: string, options?: ErrorOptions) {
        super(message, reason === "SESSION_START_FAILED" ? "INVALID_STATE" : "NOT_LOGIN", options);
        this.reason = reason;
    }
}
