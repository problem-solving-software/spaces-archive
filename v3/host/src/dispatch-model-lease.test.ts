import { expect, test } from "bun:test";
import { DurableSpaceLedgerRepository, databasePath, prepare, NOW, signedLease, session, materializedContext, InProcessWorkerRelay, waitForCondition, drainMicrotasks } from "./host-worker-execution-test-support.ts";
import { HostedAgentDispatchService } from "./hosted-agent-dispatch-service.ts";
import { coordinatorFor, serviceOptions, policy, echoHarness } from "./hosted-agent-dispatch-service-helpers.ts";

function selectedRepository() {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => NOW);
  const append = repository.append.bind(repository);
  repository.append = (spaceUid, entry) => {
    if (entry.event.event.case === "dispatchCreated") entry.event.event.value.dispatch!.requestedModelRef = "model.selected";
    return append(spaceUid, entry);
  };
  prepare(repository);
  repository.append = append;
  return { repository, path };
}

test("durable issuance refuses a model different from committed dispatch intent", () => {
  const { repository } = selectedRepository();
  try {
    expect(() => repository.issueAgentTurnExecutionLease(signedLease(), session(), materializedContext())).toThrow("model");
    expect(repository.findAgentTurnExecution("trn_agent")?.currentExecutionLease).toBeUndefined();
  } finally { repository.close(); }
});

test("lost Worker handoff resumes the exact selected model after database restart", async () => {
  const { repository, path } = selectedRepository();
  const coordinator = coordinatorFor(repository, new InProcessWorkerRelay(echoHarness([])));
  coordinator.execute = async () => { throw new Error("handoff lost"); };
  const failures: unknown[] = [];
  const service = new HostedAgentDispatchService(serviceOptions(repository, coordinator, {
    prepareExecution: policy(repository, { mutate: (prepared) => { prepared.agentSession.modelRef = "model.selected"; return prepared; } }),
    onExecutionFailed: (error) => { failures.push(error); },
  }));
  service.start();
  await waitForCondition(() => failures.length === 1);
  await service.stop();
  repository.close();
  const reopened = new DurableSpaceLedgerRepository(path, () => NOW);
  const models: string[] = [];
  const relay = new InProcessWorkerRelay(async (context) => {
    models.push(context.agentSession.modelRef);
    return echoHarness([])(context);
  });
  const resumed = new HostedAgentDispatchService(serviceOptions(reopened, coordinatorFor(reopened, relay)));
  try {
    resumed.start();
    await waitForCondition(() => models.length === 1);
    expect(models).toEqual(["model.selected"]);
    expect(reopened.findDispatch("dsp_one")?.requestedModelRef).toBe("model.selected");
    await drainMicrotasks();
  } finally { await resumed.stop(); reopened.close(); }
});

test("queued issued lease recovery refuses inconsistent retained session model before Worker effects", async () => {
  const { repository } = selectedRepository();
  const selected = session();
  selected.modelRef = "model.selected";
  repository.issueAgentTurnExecutionLease(signedLease(), selected, materializedContext());
  const findSession = repository.findAgentSession.bind(repository);
  repository.findAgentSession = (uid) => {
    const retained = findSession(uid);
    if (retained !== undefined) retained.modelRef = "model.wrong";
    return retained;
  };
  const starts: string[] = [];
  const service = new HostedAgentDispatchService(serviceOptions(repository, coordinatorFor(repository, new InProcessWorkerRelay(echoHarness(starts)))));
  try {
    service.start();
    await drainMicrotasks();
    await drainMicrotasks();
    expect(starts).toEqual([]);
  } finally { await service.stop(); repository.close(); }
});
