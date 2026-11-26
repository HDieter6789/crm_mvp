import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/server/auth/password";

const db = new PrismaClient();

async function main() {
  console.log("Seeding NextGen CRM…");

  // --- Admin user --------------------------------------------------------
  const admin = await db.user.upsert({
    where: { email: "admin@nextgen-crm.local" },
    update: {},
    create: {
      email: "admin@nextgen-crm.local",
      name: "Admin",
      role: "ADMIN",
      passwordHash: await hashPassword("admin1234"),
    },
  });

  // --- Custom field: "Entscheider" (decisionMaker) on Deal ----------------
  // (findFirst + create rather than `upsert`: the compound unique below
  // includes a nullable `customObjectId`, which is awkward to address
  // directly in a `where` for `upsert`.)
  let decisionMakerField = await db.customFieldDefinition.findFirst({
    where: { fieldKey: "decisionMaker", appliesToEntity: "DEAL" },
  });
  if (!decisionMakerField) {
    decisionMakerField = await db.customFieldDefinition.create({
      data: {
        fieldKey: "decisionMaker",
        label: "Entscheider",
        type: "TEXT",
        appliesToEntity: "DEAL",
      },
    });
  }

  // --- Custom field: "LinkedIn-Profil" on Person --------------------------
  const existingLinkedinField = await db.customFieldDefinition.findFirst({
    where: { fieldKey: "linkedinUrl", appliesToEntity: "PERSON" },
  });
  if (!existingLinkedinField) {
    await db.customFieldDefinition.create({
      data: {
        fieldKey: "linkedinUrl",
        label: "LinkedIn-Profil",
        type: "TEXT",
        appliesToEntity: "PERSON",
      },
    });
  }

  // --- Validation rule matching the brief ---------------------------------
  // "Deal > 50000 requires Entscheider filled"
  const existingRule = await db.validationRule.findFirst({
    where: { entityType: "DEAL", requiresField: "decisionMaker" },
  });
  if (!existingRule) {
    await db.validationRule.create({
      data: {
        entityType: "DEAL",
        description: "Deal > 50000 € erfordert einen eingetragenen Entscheider.",
        ruleExpression: [{ field: "amount", operator: "greaterThan", value: 50000 }],
        requiresField: "decisionMaker",
        errorMessage:
          "Bei einem Dealwert über 50.000 € muss der Entscheider (decisionMaker) angegeben werden.",
      },
    });
  }

  // --- Lead score rules ----------------------------------------------------
  const leadScoreRuleSeeds = [
    { eventType: "PAGE_VIEW" as const, points: 1, description: "Website-Besuch" },
    { eventType: "FORM_SUBMIT" as const, points: 15, description: "Formular abgeschickt" },
    { eventType: "EMAIL" as const, points: 5, description: "E-Mail-Interaktion" },
    { eventType: "CALL" as const, points: 10, description: "Telefonat geführt" },
  ];
  for (const rule of leadScoreRuleSeeds) {
    const existing = await db.leadScoreRule.findFirst({
      where: { eventType: rule.eventType, description: rule.description },
    });
    if (!existing) {
      await db.leadScoreRule.create({ data: rule });
    }
  }

  // --- Example workflow matching the brief exactly -------------------------
  const existingWorkflow = await db.workflowDefinition.findFirst({
    where: { name: "Onboarding bei Gewinn eines Großdeals" },
  });
  if (!existingWorkflow) {
    await db.workflowDefinition.create({
      data: {
        name: "Onboarding bei Gewinn eines Großdeals",
        triggerEntity: "DEAL",
        triggerEvent: "STATUS_CHANGED",
        conditions: [
          { field: "stage", operator: "equals", value: "CLOSED_WON" },
          { field: "amount", operator: "greaterThan", value: 50000 },
        ],
        actions: [
          { type: "createRecord", config: { model: "OnboardingProject" } },
          { type: "assignTask", config: { title: "Kickoff-Call mit Kunde planen" } },
          { type: "sendWebhook", config: { url: "" } },
        ],
        isActive: true,
        createdById: admin.id,
      },
    });
  }

  // --- Sample company / person / deal --------------------------------------
  const company = await db.company.upsert({
    where: { domain: "beispiel-gmbh.de" },
    update: {},
    create: {
      name: "Beispiel GmbH",
      domain: "beispiel-gmbh.de",
      industry: "Maschinenbau",
      website: "https://beispiel-gmbh.de",
    },
  });

  const person = await db.person.upsert({
    where: { email: "erika.musterfrau@beispiel-gmbh.de" },
    update: {},
    create: {
      firstName: "Erika",
      lastName: "Musterfrau",
      email: "erika.musterfrau@beispiel-gmbh.de",
      phone: "+49 30 1234567",
      jobTitle: "Einkaufsleiterin",
      companyId: company.id,
    },
  });

  const existingDeal = await db.deal.findFirst({
    where: { title: "Jahresvertrag Beispiel GmbH" },
  });
  const deal =
    existingDeal ??
    (await db.deal.create({
      data: {
        title: "Jahresvertrag Beispiel GmbH",
        amount: 75000,
        stage: "NEGOTIATION",
        companyId: company.id,
        personId: person.id,
      },
    }));

  await db.customFieldValue.upsert({
    where: {
      fieldDefinitionId_entityType_entityId: {
        fieldDefinitionId: decisionMakerField.id,
        entityType: "DEAL",
        entityId: deal.id,
      },
    },
    update: {},
    create: {
      fieldDefinitionId: decisionMakerField.id,
      entityType: "DEAL",
      entityId: deal.id,
      valueText: "Erika Musterfrau",
    },
  });

  // --- Sample activity + task for the timeline ------------------------------
  await db.activityEvent.create({
    data: {
      type: "FORM_SUBMIT",
      entityType: "PERSON",
      entityId: person.id,
      payload: { formName: "Kontaktformular Website" },
    },
  });
  await db.task.create({
    data: {
      title: "Angebot nachfassen",
      personId: person.id,
      relatedEntityType: "PERSON",
      relatedEntityId: person.id,
      assignedToId: admin.id,
    },
  });

  // --- Sample smart view (power dialer list) --------------------------------
  const existingView = await db.smartView.findFirst({
    where: { name: "Hohe Lead Scores" },
  });
  if (!existingView) {
    await db.smartView.create({
      data: {
        name: "Hohe Lead Scores",
        entityType: "PERSON",
        filterConfig: {
          conditions: [{ field: "leadScore", operator: "greaterThan", value: 0 }],
        },
        ownerId: admin.id,
        isPowerDialerList: true,
      },
    });
  }

  console.log("Seed abgeschlossen.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await db.$disconnect();
  });
