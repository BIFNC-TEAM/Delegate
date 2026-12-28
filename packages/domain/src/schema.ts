import { z } from "zod";
import { agentBehaviorSchema } from "./agent-behavior";

export const channelSchema = z.enum([
  "private_chat",
  "group_mention",
  "group_reply",
  "channel_entry",
]);

export const audienceRoleSchema = z.enum([
  "lead",
  "partner",
  "candidate",
  "media",
  "community",
  "other",
]);

export const knowledgeDocumentKindSchema = z.enum([
  "bio",
  "faq",
  "policy",
  "pricing",
  "case_study",
  "deck",
  "calendar",
  "download",
]);

export const representativeSkillSchema = z.enum([
  "faq_reply",
  "lead_qualify",
  "intake_collect",
  "quote_request_collect",
  "material_delivery",
  "scheduling_request",
  "human_handoff",
  "paid_unlock",
]);

export const skillPackSourceSchema = z.enum(["builtin", "owner_upload", "clawhub"]);

export const groupActivationSchema = z.enum(["mention_only", "reply_or_mention", "always"]);

export const planTierSchema = z.enum(["free", "pass", "deep_help", "sponsor"]);

export const inquiryIntentSchema = z.enum([
  "faq",
  "collaboration",
  "pricing",
  "materials",
  "scheduling",
  "handoff",
  "refund",
  "discount",
  "candidate",
  "media",
  "support",
  "restricted",
  "unknown",
]);

export const knowledgeDocumentSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: knowledgeDocumentKindSchema,
  summary: z.string(),
  url: z.string().url().refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Public knowledge URLs must use HTTP or HTTPS.").optional(),
});

export const conversationContractSchema = z.object({
  // Zero is the explicit no-trial boundary used by CREDITS_ONLY and is also a
  // valid trial configuration before an owner switches access modes.
  freeReplyLimit: z.number().int().nonnegative(),
  handoffWindowHours: z.number().int().positive(),
});

export const knowledgePackSchema = z.object({
  identitySummary: z.string(),
  faq: z.array(knowledgeDocumentSchema),
  materials: z.array(knowledgeDocumentSchema),
  policies: z.array(knowledgeDocumentSchema),
});

export const skillPackSchema = z.object({
  id: z.string(),
  slug: z.string(),
  displayName: z.string(),
  source: skillPackSourceSchema,
  summary: z.string(),
  version: z.string().optional(),
  sourceUrl: z.string().url().optional(),
  ownerHandle: z.string().optional(),
  verificationTier: z.string().optional(),
  capabilityTags: z.array(z.string()),
  executesCode: z.boolean(),
  instructions: z.string().min(1).optional(),
  instructionsSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  releaseId: z.string().min(1).optional(),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
  resources: z.array(z.string().min(1)).max(32).optional(),
  enabled: z.boolean(),
  installStatus: z.enum(["available", "installed", "update_available"]),
});

export const representativeSchema = z.object({
  id: z.string(),
  slug: z.string(),
  ownerName: z.string(),
  name: z.string(),
  avatarUrl: z.string().url().optional(),
  tagline: z.string(),
  tone: z.string(),
  agentBehavior: agentBehaviorSchema.optional(),
  languages: z.array(z.string()),
  groupActivation: groupActivationSchema,
  skills: z.array(representativeSkillSchema),
  skillPacks: z.array(skillPackSchema),
  knowledgePack: knowledgePackSchema,
  contract: conversationContractSchema,
  handoffPrompt: z.string(),
});

export type Channel = z.infer<typeof channelSchema>;
export type AudienceRole = z.infer<typeof audienceRoleSchema>;
export type KnowledgeDocument = z.infer<typeof knowledgeDocumentSchema>;
export type RepresentativeSkill = z.infer<typeof representativeSkillSchema>;
export type SkillPackSource = z.infer<typeof skillPackSourceSchema>;
export type GroupActivation = z.infer<typeof groupActivationSchema>;
export type PlanTier = z.infer<typeof planTierSchema>;
export type InquiryIntent = z.infer<typeof inquiryIntentSchema>;
export type ConversationContract = z.infer<typeof conversationContractSchema>;
export type KnowledgePack = z.infer<typeof knowledgePackSchema>;
export type SkillPack = z.infer<typeof skillPackSchema>;
export type Representative = z.infer<typeof representativeSchema>;
