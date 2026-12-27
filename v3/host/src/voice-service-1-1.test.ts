import { describe, expect, test } from "bun:test";
import {
  createTransportTestFixture,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  fixtures,
} from "./voice-service-helpers.ts";

describe("profile.voice/1 Host core", () => {
test("validates optional Concierge controller uid and only rejects a collision when both controllers are defined", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const budgetControllerUid = transportTestUid("prt", 50_698);
    expect(() => new DurableHostRouter({
      ...fixture.configuration,
      voiceRoutingControllerParticipantUid: "not-a-participant-uid",
    })).toThrow(TypeError);
    expect(() => new DurableHostRouter({
      ...fixture.configuration,
      budgetControllerParticipantUid: budgetControllerUid,
      voiceRoutingControllerParticipantUid: budgetControllerUid,
    })).toThrow(TypeError);
    const configWithoutVoiceController = { ...fixture.configuration };
    delete configWithoutVoiceController.voiceRoutingControllerParticipantUid;
    expect(() => new DurableHostRouter(configWithoutVoiceController)).not.toThrow();
    const configWithoutBudgetController = { ...fixture.configuration };
    delete configWithoutBudgetController.budgetControllerParticipantUid;
    configWithoutBudgetController.voiceRoutingControllerParticipantUid =
      transportTestUid("prt", 50_699);
    expect(() => new DurableHostRouter(configWithoutBudgetController)).not.toThrow();
  });
});
