import { writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { formatWithOptions, inspect } from "node:util";
import { onTestFailed } from "vitest";

type Category = "wire" | "channel" | "native" | "log";

interface FlightEntry {
    elapsedMs: number;
    category: Category;
    event: string;
    detail?: unknown;
}

const inspectOptions = {
    breakLength: Infinity,
    customInspect: false,
    depth: 2,
    maxArrayLength: 5,
    maxStringLength: 180,
};

export class FlightRecorder {
    private readonly started = performance.now();
    private readonly entries: FlightEntry[] = [];
    private readonly observers = new Set<() => void>();
    private readonly capacity: number;
    private next = 0;

    readonly logger = {
        trace: this.log("trace"),
        debug: this.log("debug"),
        info: this.log("info"),
        warn: this.log("warn"),
        error: this.log("error"),
        fatal: this.log("fatal"),
    };

    constructor(capacity = 50) {
        if (!Number.isSafeInteger(capacity) || capacity < 1) {
            throw new RangeError("Flight recorder capacity must be a positive integer");
        }
        this.capacity = capacity;
    }

    record(category: Category, event: string, detail?: unknown): void {
        this.entries[this.next] = {
            elapsedMs: performance.now() - this.started,
            category,
            event,
            detail,
        };
        this.next = (this.next + 1) % this.capacity;
        for (const observer of this.observers) observer();
    }

    onRecord(observer: () => void): () => void {
        this.observers.add(observer);
        return () => this.observers.delete(observer);
    }

    format(): string {
        const ordered = [...this.entries.slice(this.next), ...this.entries.slice(0, this.next)];
        return ordered
            .map(({ elapsedMs, category, event, detail }) => {
                const formatted = detail === undefined ? "" : ` ${inspect(detail, inspectOptions)}`;
                return `+${elapsedMs.toFixed(1)}ms [${category}] ${event}${formatted}`
                    .replace(/[\r\n]+/g, " ")
                    .slice(0, 600);
            })
            .join("\n");
    }

    private log(level: string): (detail?: unknown, ...args: unknown[]) => void {
        return (detail, ...args) => {
            if (typeof detail === "string") {
                this.record("log", level, formatWithOptions(inspectOptions, detail, ...args));
                return;
            }
            const [message, ...values] = args;
            const event =
                typeof message === "string"
                    ? `${level} ${formatWithOptions(inspectOptions, message, ...values)}`
                    : level;
            this.record("log", event, detail);
        };
    }
}

export function attachFailureDump(recorder: FlightRecorder): void {
    onTestFailed(() => {
        // Vitest can suppress captured console output even inside a failure hook.
        writeSync(2, `\nIntegration flight recorder\n${recorder.format()}\n`);
    });
}
