import { createTRPCRouter } from "./trpc";
import { authRouter } from "./routers/auth";
import { personRouter } from "./routers/person";
import { companyRouter } from "./routers/company";
import { dealRouter } from "./routers/deal";
import { taskRouter } from "./routers/task";
import { callRouter } from "./routers/call";
import { activityEventRouter } from "./routers/activityEvent";
import { workflowRouter } from "./routers/workflow";
import { smartViewRouter } from "./routers/smartView";
import { customFieldRouter } from "./routers/customField";
import { sequenceRouter } from "./routers/sequence";
import { documentRouter } from "./routers/document";
import { validationRuleRouter } from "./routers/validationRule";
import { dashboardRouter } from "./routers/dashboard";
import { sipgateRouter } from "./routers/sipgate";

export const appRouter = createTRPCRouter({
  auth: authRouter,
  person: personRouter,
  company: companyRouter,
  deal: dealRouter,
  task: taskRouter,
  calls: callRouter,
  activityEvent: activityEventRouter,
  workflow: workflowRouter,
  smartView: smartViewRouter,
  customField: customFieldRouter,
  sequence: sequenceRouter,
  document: documentRouter,
  validationRule: validationRuleRouter,
  dashboard: dashboardRouter,
  sipgate: sipgateRouter,
});

export type AppRouter = typeof appRouter;
