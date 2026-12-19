import { z } from 'zod';

export const TriggerSchema = z.object({
  type: z.literal('comment_keyword'),
  platform: z.string().min(1),
  postScope: z.union([z.literal('all'), z.object({ postIds: z.array(z.string()).min(1) })]),
  keywords: z.array(z.string().trim().min(1)).min(1),
  match: z.enum(['whole_word', 'contains']), // case-insensitive either way
});

const text = z.string().trim().min(1).max(1000);

export const StepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('reply_to_comment'), text }),
  z.object({ type: z.literal('send_dm'), text }), // supports {{variables}}
  z.object({
    type: z.literal('wait_for_reply'),
    validate: z.enum(['email', 'any']),
    saveAs: z.string().regex(/^[a-zA-Z_]\w*$/),
    retryText: text,
    maxAttempts: z.number().int().min(1).max(10),
    timeoutHours: z.number().positive().max(24 * 30),
  }),
]);

const VARIABLE = /\{\{\s*(\w+)\s*\}\}/g;

export const AutomationDefinitionSchema = z
  .object({ trigger: TriggerSchema, steps: z.array(StepSchema).min(1).max(50) })
  .superRefine((def, ctx) => {
    // A {{variable}} must have been collected by an earlier wait step.
    const known = new Set<string>();
    def.steps.forEach((step, i) => {
      if (step.type === 'wait_for_reply') {
        known.add(step.saveAs);
        return;
      }
      for (const [, name] of step.text.matchAll(VARIABLE)) {
        if (name && !known.has(name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['steps', i, 'text'],
            message: `{{${name}}} is used before any step collects it`,
          });
        }
      }
    });
  });

export type Trigger = z.infer<typeof TriggerSchema>;
export type Step = z.infer<typeof StepSchema>;
export type ActionStep = Exclude<Step, { type: 'wait_for_reply' }>;
export type WaitStep = Extract<Step, { type: 'wait_for_reply' }>;
export type AutomationDefinition = z.infer<typeof AutomationDefinitionSchema>;

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(VARIABLE, (_, name: string) => vars[name] ?? '');
}

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-zA-Z]{2,}/;

/** Returns the accepted value, or null if the reply does not satisfy the validator. */
export function validateReply(kind: WaitStep['validate'], reply: string): string | null {
  const trimmed = reply.trim();
  if (kind === 'any') return trimmed.length > 0 ? trimmed : null;
  // Accepts "ana@example.com" and "sure, it's ana@example.com."
  const found = trimmed.match(EMAIL)?.[0].replace(/[.,;:!?]+$/, '');
  return found ? found.toLowerCase() : null;
}
