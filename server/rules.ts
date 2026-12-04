import type { RuleType } from './types.ts';

export interface DefaultRule {
  name: string;
  type: RuleType;
  instruction: string;
}

/** Starter rulebook, inserted once on first run. Everything here can be edited or switched off in Settings. */
export const DEFAULT_RULES: DefaultRule[] = [
  {
    name: 'Automated screening is not an assessment',
    type: 'status',
    instruction:
      "Use status 'screening' for automated pre-screening steps where no person is evaluating the candidate yet: one-way or recorded video interviews (e.g. Spark Hire, HireVue), profile builders, AI chat or voice screens, self-introduction videos. Use 'assessment' only for a test or task a person will evaluate (coding challenge, take-home, case study, technical quiz).",
  },
  {
    name: 'Hiring platforms are not the company',
    type: 'linking',
    instruction:
      "Mail from hiring platforms (Spark Hire, HireVue, Workable, Workday, Ashby, Lever, Greenhouse, SmartRecruiters, LinkedIn, Indeed, InfoJobs) is sent on behalf of a company. The company is the one named in the subject or body (for example 'your next step with X'), never the platform.",
  },
  {
    name: 'Same application, different senders',
    type: 'linking',
    instruction:
      "Emails about one application often come from different senders and different threads (application platform, video platform, the company itself). If the company matches an open application and the role matches or is an obviously equivalent generic title (for example 'Technical role' for a QA Automation Engineer role), it is the same application.",
  },
  {
    name: 'Reminders are not progress',
    type: 'reminders',
    instruction:
      "A reminder or follow-up that repeats an earlier request is the same step. Report the same status as the original email; never treat it as a new stage.",
  },
  {
    name: 'One-way video interviews',
    type: 'skip',
    instruction: "I do not do one-way or recorded video interviews. If an email asks me to record video answers, set skipRule to this rule's name.",
  },
];
