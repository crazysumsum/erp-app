import { attributeValueInvalid } from "./itemErrors.js";

const columns = {
  text: "value_text", long_text: "value_text", decimal: "value_decimal",
  boolean: "value_boolean", date: "value_date", single_option: "option_id"
};

function validateValue(definition, value, active) {
  const invalid = reason => { throw attributeValueInvalid(`${definition.name}：${reason}`); };
  if (value === null) {
    if (active && definition.required_for_activation) invalid("已啟用商品的必填屬性不可清除");
    return;
  }
  switch (definition.data_type) {
    case "text":
    case "long_text":
      if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 65535) invalid("請填寫有效文字（最多 65535 bytes）");
      break;
    case "decimal":
      if (typeof value !== "string" || !/^-?\d{1,14}(?:\.\d{1,6})?$/u.test(value)) invalid("數字最多 14 位整數及 6 位小數");
      break;
    case "boolean":
      if (typeof value !== "boolean") invalid("請選擇是或否");
      break;
    case "date":
      if (!Number.isSafeInteger(value) || value < 0 || value > 253402300799999) invalid("請填寫有效日期");
      break;
    case "single_option":
      if (!Number.isSafeInteger(value) || value < 1) invalid("請選擇有效選項");
      break;
    default:
      invalid("不支援的屬性類型");
  }
}

// The parent version update has locked this Item. Only submitted IDs may change.
export async function applyItemAttributeChanges(connection, { itemId, categoryId, active, changes, actorId, nowMs, detail }) {
  const ids = changes.map(change => change.attributeId);
  if (!categoryId || ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
    throw attributeValueInvalid("請核對分類及屬性編號，屬性不可重複");
  }

  const [rows] = await connection.query(
    `SELECT d.id, d.name, d.data_type, ca.required_for_activation,
            av.option_id, av.value_text, av.value_decimal, av.value_boolean, av.value_date
       FROM item_category_attributes ca
       JOIN item_attribute_definitions d ON d.id = ca.attribute_id
       LEFT JOIN item_attribute_values av ON av.attribute_id = d.id AND av.item_id = ?
      WHERE ca.category_id = ? AND d.is_variant = 0 AND d.status = 'active'
        AND d.id IN (${ids.map(() => "?").join(",")}) ORDER BY d.id FOR SHARE`,
    [itemId, categoryId, ...ids]
  );
  if (rows.length !== ids.length) throw attributeValueInvalid("屬性未啟用、不屬於此分類或用於區分規格，請重新載入");

  const values = new Map(changes.map(change => [change.attributeId, change.value]));
  for (const row of rows) {
    const id = Number(row.id);
    const value = values.get(id);
    validateValue(row, value, active);
    if (row.data_type === "single_option" && value !== null) {
      const [options] = await connection.query(
        "SELECT id FROM item_attribute_options WHERE attribute_id = ? AND id = ? AND status = 'active' FOR SHARE", [id, value]
      );
      if (!options.length) throw attributeValueInvalid(`${row.name}：選項不屬於此屬性或已停用`);
    }

    const column = columns[row.data_type];
    const previous = row[column];
    if (value === null) {
      if (previous === null) continue;
      await connection.execute("DELETE FROM item_attribute_values WHERE item_id = ? AND attribute_id = ?", [itemId, id]);
    } else {
      await connection.execute(
        `INSERT INTO item_attribute_values (item_id, attribute_id, option_id, value_text, value_decimal, value_boolean, value_date, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
         ON DUPLICATE KEY UPDATE option_id = incoming.option_id, value_text = incoming.value_text,
           value_decimal = incoming.value_decimal, value_boolean = incoming.value_boolean, value_date = incoming.value_date,
           updated_at = incoming.updated_at, updated_by = incoming.updated_by`,
        [itemId, id, ...["option_id", "value_text", "value_decimal", "value_boolean", "value_date"].map(key => key === column ? value : null), nowMs, actorId]
      );
    }
    const before = previous !== null && row.data_type === "boolean" ? Boolean(Number(previous)) : previous;
    detail[`屬性 #${id}（${row.name}）`] = { before, after: value };
  }
}
