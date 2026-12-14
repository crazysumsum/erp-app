/** 貸項及退款命令在同一交易內先鎖這一列，再處理核銷或退款。 */
export async function lockCreditNote(tx, creditNoteId) {
  const [[credit]] = await tx.query(`SELECT *, CAST(supplier_return_id AS CHAR) AS supplier_return_id_text,
    DATE_FORMAT(credit_date, '%Y-%m-%d') AS credit_date_text
    FROM ap_credit_notes WHERE id = ? FOR UPDATE`, [creditNoteId]);
  return credit ?? null;
}
