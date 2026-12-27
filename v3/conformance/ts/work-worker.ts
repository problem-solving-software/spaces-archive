interface WorkerRequest {
  readonly leasePurpose: "PRECHECK" | "VERIFICATION" | "BRIDGE_WEBHOOK" | "BRIDGE_COMMAND";
  readonly expectedPurpose: "PRECHECK" | "VERIFICATION" | "BRIDGE_WEBHOOK" | "BRIDGE_COMMAND";
  readonly consumed: boolean;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly acknowledged?: boolean;
}

const encoded = process.argv[2];
if (!encoded) throw new Error("worker request is required");
const request = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as WorkerRequest;

if (request.consumed || request.leasePurpose !== request.expectedPurpose) {
  process.stdout.write(JSON.stringify({ accepted: false, code: "INVALID_LEASE" }));
} else {
  process.stdout.write(JSON.stringify({
    accepted: true,
    exitCode: request.exitCode ?? 0,
    timedOut: request.timedOut ?? false,
    acknowledged: request.acknowledged ?? false,
  }));
}
