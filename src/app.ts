import express from "express";
import {createHash, randomUUID} from "node:crypto";

import {authRouter} from "./auth/auth.router.js";
import {calendarEventRouter} from "./calendar-event/calendar-event.router.js";
import {callRecordRouter} from "./call-record/call-record.router.js";
import {appConfig} from "./config/app.js";
import {customerInteractionRouter} from "./customer-interaction/customer-interaction.router.js";
import {eventBaseTypeRouter} from "./event-base-type/event-base-type.router.js";
import {eventBookingRouter} from "./event-booking/event-booking.router.js";
import {eventMatchWindowRouter} from "./event-match-window/event-match-window.router.js";
import {eventStatusRouter} from "./event-status/event-status.router.js";
import {eventTypeRouter} from "./event-type/event-type.router.js";
import {fileRouter} from "./file/file.router.js";
import {followupRouter} from "./followup/followup.router.js";
import {isHttpError} from "./auth/http-error.js";
import {paymentRouter} from "./payment/payment.router.js";
import {roleAssignmentRouter} from "./role-assignment/role-assignment.router.js";
import {serviceRouter} from "./service/service.router.js";
import {serviceCategoryRouter} from "./service-category/service-category.router.js";
import {serviceGradeRouter} from "./service-grade/service-grade.router.js";
import {servicePackageRouter} from "./service-package/service-package.router.js";
import {serviceProviderRouter} from "./service-provider/service-provider.router.js";
import {storedFileRouter} from "./stored-file/stored-file.router.js";
import {userRouter} from "./user/user.router.js";

const allowedUnexpectedErrorClasses = new Set([
    "Error",
    "TypeError",
    "RangeError",
    "ReferenceError",
    "DriverAdapterError",
    "PrismaClientKnownRequestError",
    "PrismaClientUnknownRequestError",
    "PrismaClientInitializationError",
]);

const getSafeErrorClass = (error: unknown): string =>
    error instanceof Error && allowedUnexpectedErrorClasses.has(error.name)
        ? error.name
        : "Error";

const getSafeErrorCode = (error: unknown): string => {
    if (typeof error !== "object" || error === null || !("code" in error)) {
        return "unclassified";
    }

    const code = error.code;
    if (
        typeof code === "string" &&
        (/^P\d{4}$/.test(code) ||
            ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(code))
    ) {
        return code;
    }

    return "unclassified";
};

const getStackFingerprint = (error: unknown, errorClass: string): string => {
    const stackFrames =
        error instanceof Error && typeof error.stack === "string"
            ? error.stack
                .split("\n")
                .slice(1)
                .map((line) => line.trim())
                .filter((line) => line.startsWith("at "))
                .join("\n")
            : "";

    return createHash("sha256")
        .update(stackFrames || errorClass)
        .digest("hex")
        .slice(0, 16);
};

const getTraceId = (request: express.Request): string | null => {
    const traceContext = request.header("x-cloud-trace-context");
    const match =
        traceContext === undefined
            ? null
            : /^([0-9a-f]{32})(?:\/\d+)?(?:;o=[01])?$/i.exec(traceContext);

    return match?.[1]?.toLowerCase() ?? null;
};

const getRouteTemplate = (request: express.Request): string => {
    const route = request.route as {path?: unknown} | undefined;
    return typeof route?.path === "string" ? route.path : "unmatched";
};

type BodyFault = {statusCode: number; message: string};

// The types that Express's body parser gives to faults of the caller.
const bodyFaultsByType: ReadonlyMap<unknown, BodyFault> = new Map([
    ["entity.too.large", {statusCode: 413, message: "Request body is too large."}],
    ["charset.unsupported", {statusCode: 415, message: "Request body must use a supported charset, such as UTF-8."}],
    ["encoding.unsupported", {statusCode: 415, message: "Request body must use a supported content encoding."}],
    ["request.aborted", {statusCode: 400, message: "Request body is incomplete."}],
]);

// What zlib reports for corrupt or truncated data. The last pattern is for Brotli. Running out of memory isn't here.
const corruptDataCodePattern = /^(?:Z_DATA_ERROR|Z_BUF_ERROR|Z_NEED_DICT|ERR_\w*_ERROR_FORMAT_\w+)$/;

const getBodyFault = (error: unknown): BodyFault | null => {
    if (!(error instanceof Error)) {
        return null;
    }

    const {type, code, status} = error as Error & {type?: unknown; code?: unknown; status?: unknown};

    // The body parser adds the status, so decompression elsewhere doesn't match.
    if (status === 400 && typeof code === "string" && corruptDataCodePattern.test(code)) {
        return {statusCode: 400, message: "Request body could not be decompressed."};
    }

    return bodyFaultsByType.get(type) ?? null;
};

export const app = express();

// Decides which X-Forwarded-For entry request.ip is, and so which address the sign-in limits count.
app.set("trust proxy", appConfig.trustProxyHops);

app.use((_request, response, next) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.setHeader("x-request-id", requestId);
    // A phone whose clock is moved back takes a stored answer for a fresh one, and doesn't ask again.
    response.setHeader("Cache-Control", "no-store");
    next();
});

app.use(express.json());

app.get("/health", (_request, response) => {
    response.status(200).json({
        status: "ok",
        timestamp: new Date().toISOString(),
    });
});

app.use("/auth", authRouter);
app.use("/event-bookings", eventBookingRouter);
app.use("/calendar-events", calendarEventRouter);
app.use("/call-records", callRecordRouter);
app.use("/customer-interactions", customerInteractionRouter);
app.use("/event-base-types", eventBaseTypeRouter);
app.use("/event-match-window", eventMatchWindowRouter);
app.use("/event-statuses", eventStatusRouter);
app.use("/event-types", eventTypeRouter);
app.use("/files", fileRouter);
app.use("/followups", followupRouter);
app.use("/payments", paymentRouter);
app.use("/role-assignments", roleAssignmentRouter);
app.use("/services", serviceRouter);
app.use("/service-categories", serviceCategoryRouter);
app.use("/service-grades", serviceGradeRouter);
app.use("/service-packages", servicePackageRouter);
app.use("/service-providers", serviceProviderRouter);
app.use("/stored-files", storedFileRouter);
app.use("/users", userRouter);

app.use((error: unknown, request: express.Request, response: express.Response, _next: express.NextFunction) => {
    if (isHttpError(error)) {
        response.status(error.statusCode).json({
            error: error.message,
            code: error.code, // JSON leaves it out when there is none.
        });
        return;
    }

    if (error instanceof SyntaxError && "body" in error) {
        response.status(400).json({
            error: "Request body must be valid JSON.",
        });
        return;
    }

    const bodyFault = getBodyFault(error);
    if (bodyFault !== null) {
        response.status(bodyFault.statusCode).json({
            error: bodyFault.message,
        });
        return;
    }

    // Express sets this status when it can't decode a path parameter. Other URIErrors are faults of ours.
    if (error instanceof URIError && "status" in error && error.status === 400) {
        response.status(400).json({
            error: "Request path must be correctly encoded.",
        });
        return;
    }

    const errorClass = getSafeErrorClass(error);
    console.error(
        "[http] unhandled request error",
        JSON.stringify({
            requestId: response.locals.requestId,
            traceId: getTraceId(request),
            method: request.method,
            route: getRouteTemplate(request),
            errorClass,
            errorCode: getSafeErrorCode(error),
            fingerprint: getStackFingerprint(error, errorClass),
        }),
    );

    response.status(500).json({
        error: "Internal server error.",
    });
});
