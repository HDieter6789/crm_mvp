import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { mapPrismaError } from "../../src/server/api/prismaErrors";

// Run with: npm run test:unit
// Pure mapping logic — no database involved.

function prismaError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError(`\nInvalid invocation:\n\n${code} happened`, {
    code,
    clientVersion: Prisma.prismaVersion.client,
    meta,
  });
}

describe("mapPrismaError", () => {
  it("maps P2002 on email to CONFLICT with a readable message", () => {
    const err = prismaError("P2002", { modelName: "Person", target: ["email"] });
    const mapped = mapPrismaError(err);
    assert.ok(mapped instanceof TRPCError);
    assert.equal(mapped.code, "CONFLICT");
    assert.equal(mapped.message, "E-Mail existiert bereits.");
    assert.equal(mapped.cause, err);
  });

  it("recognises constraint-name targets and unknown fields", () => {
    assert.equal(mapPrismaError(prismaError("P2002", { target: "Company_domain_key" }))?.message, "Domain existiert bereits.");
    const generic = mapPrismaError(prismaError("P2002", { target: ["sequenceId", "personId"] }));
    assert.equal(generic?.code, "CONFLICT");
    assert.equal(generic?.message, "Ein Datensatz mit diesen Werten existiert bereits.");
    assert.equal(mapPrismaError(prismaError("P2002"))?.code, "CONFLICT");
  });

  it("maps P2025 to NOT_FOUND", () => {
    const mapped = mapPrismaError(prismaError("P2025", { modelName: "Person" }));
    assert.equal(mapped?.code, "NOT_FOUND");
    assert.equal(mapped?.message, "Datensatz nicht gefunden.");
  });

  it("maps P2003 on create/update to NOT_FOUND naming the missing target", () => {
    const mapped = mapPrismaError(
      prismaError("P2003", { modelName: "SequenceEnrollment", constraint: "SequenceEnrollment_personId_fkey" })
    );
    assert.equal(mapped?.code, "NOT_FOUND");
    assert.equal(mapped?.message, "Person nicht gefunden.");
    // Older engines report field_name with an " (index)" suffix.
    assert.equal(
      mapPrismaError(prismaError("P2003", { field_name: "SequenceEnrollment_sequenceId_fkey (index)" }))?.message,
      "Sequenz nicht gefunden."
    );
    const unknown = mapPrismaError(prismaError("P2003", { field_name: "companyId" }));
    assert.equal(unknown?.code, "NOT_FOUND");
    assert.equal(unknown?.message, "Verknüpfter Datensatz nicht gefunden.");
  });

  it("maps P2003 on delete of a still-referenced record to BAD_REQUEST", () => {
    const mapped = mapPrismaError(
      prismaError("P2003", { modelName: "Person", constraint: "SequenceEnrollment_personId_fkey" })
    );
    assert.equal(mapped?.code, "BAD_REQUEST");
    assert.equal(mapped?.message, "Datensatz wird noch verwendet und kann nicht gelöscht werden.");
  });

  it("leaves every other error alone", () => {
    assert.equal(mapPrismaError(prismaError("P2010")), null);
    assert.equal(mapPrismaError(new Error("P2002")), null);
    assert.equal(mapPrismaError(Object.assign(new Error("x"), { code: "P2002" })), null);
    assert.equal(mapPrismaError(new TRPCError({ code: "BAD_REQUEST" })), null);
    assert.equal(mapPrismaError(undefined), null);
    assert.equal(mapPrismaError("P2025"), null);
  });
});
