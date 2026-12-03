import { ApplicationError } from "../../framework/errors/ApplicationError.js";

// Publish only after the assignments and their new session versions commit together.
export async function changeAssignments(database, revocation, reason, work) {
  let committed;
  try {
    committed = await database.withTransaction(async connection => {
      const change = await work(connection);
      await revocation.revokeInTransaction(connection, change.subjects, { reason });
      return change;
    }, { isolationLevel: "SERIALIZABLE" });
  } catch (error) {
    if (!["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(error.cause?.code ?? error.code)) throw error;
    throw new ApplicationError("角色資料正被更新，請重新整理後重試", { code: "CONCURRENT_OPERATION", statusCode: 409, cause: error });
  }
  await revocation.publishCommitted(committed.subjects, { reason });
  return committed.result;
}
