import { clawHubContentDigest } from "../../../registry/src/clawhub-release";
import { BODY_ONLY_VERSION, INSTRUCTIONS, RESOURCE_FIXTURES, TARGET, sha256 } from "./cases";

const textResources = RESOURCE_FIXTURES.map(file => ({
  path: file.path, text: file.text, sha256: sha256(file.text), size: Buffer.byteLength(file.text),
}));

export const SKILL_FIXTURE = {
  ...TARGET,
  instructions: INSTRUCTIONS,
  textResources,
  contentIndex: {
    required: [],
    evidence: {},
    scenes: {},
  },
};

export const FIXTURE_DIGEST = clawHubContentDigest(SKILL_FIXTURE);
export const BODY_ONLY_FIXTURE = {
  ...SKILL_FIXTURE,
  version: BODY_ONLY_VERSION,
  textResources: [],
  contentIndex: { required: [], scenes: {}, evidence: {} },
};
export const BODY_ONLY_DIGEST = clawHubContentDigest(BODY_ONLY_FIXTURE);
