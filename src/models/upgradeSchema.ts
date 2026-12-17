import { QueryTypes, type Sequelize } from 'sequelize';

type Column = {
  tableName: string;
  fieldName: string;
  definition: string;
  nullable: string;
  defaultValue: string | null;
};

/** 以真实结构记录进度。MySQL DDL 隐式提交，重试只补缺项，不重建表。 */
export async function upgradeSchema(db: Sequelize, rules: string) {
  const columns = await db.query<Column>(
    `SELECT TABLE_NAME AS tableName,COLUMN_NAME AS fieldName,
 COLUMN_TYPE AS definition, IS_NULLABLE AS nullable,COLUMN_DEFAULT AS defaultValue
 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()`,
    { type: QueryTypes.SELECT },
  );
  const tables = new Map<string, Map<string, Column>>();
  for (const c of columns) {
    const fields = tables.get(c.tableName) ?? new Map<string, Column>();
    fields.set(c.fieldName, c);
    tables.set(c.tableName, fields);
  }
  const qi = db.getQueryInterface();
  const kind = tables.get('d2c_credential')?.get('kind');
  if (kind && kind.definition !== "enum('figma','model')") {
    if (
      kind.definition !== "enum('figma')" ||
      kind.nullable !== 'NO' ||
      kind.defaultValue !== 'figma'
    )
      throw new Error('d2c_credential.kind 与已知历史结构不符，拒绝覆盖自定义枚举');
    console.log('扩展 d2c_credential.kind 枚举');
    await db.query(
      "ALTER TABLE `d2c_credential` MODIFY COLUMN `kind` ENUM('figma','model') NOT NULL DEFAULT 'figma'",
    );
  }
  for (const model of Object.values(db.models)) {
    const table = model.tableName;
    const existing = tables.get(table);
    if (existing) {
      for (const [attribute, field] of Object.entries(model.getAttributes())) {
        const name = field.field ?? attribute;
        if (existing.has(name) || String(field.type) === 'VIRTUAL') continue;
        if (
          field.primaryKey ||
          field.autoIncrement ||
          field.references ||
          field.unique ||
          (field.allowNull === false && field.defaultValue == null)
        ) {
          throw new Error(table + '.' + name + ' 缺少安全的增量定义，请先核对旧库结构');
        }
        console.log('新增字段', table + '.' + name);
        await qi.addColumn(table, name, field);
      }
    }
    // Sequelize 在 alter 关闭时也会按名称补齐模型索引。先补列，保证新索引引用的列存在。
    try {
      await model.sync({ force: false, alter: false });
    } catch (e) {
      console.error('建表或索引检查失败', table);
      throw e;
    }
  }
  // 规则中心独立于 Sequelize 注册表，表和索引以随镜像发布的固定 SQL 为准。
  for (const statement of rules.split(/;\s*(?=CREATE TABLE|$)/).filter((s) => s.trim())) {
    const table = statement.match(/CREATE TABLE IF NOT EXISTS `(\w+)`/)?.[1];
    if (!table) throw new Error('规则中心建表脚本无效');
    if (!tables.has(table)) {
      await db.query(statement);
      continue;
    }
    const indexes = (await qi.showIndex(table)) as { name: string }[];
    for (const [, unique, name, fields] of statement.matchAll(
      /(UNIQUE )?KEY `(\w+)` \(([`\w, ]+)\)/g,
    )) {
      if (indexes.some((i) => i.name === name)) continue;
      console.log('新增索引', table + '.' + name);
      await qi.addIndex(
        table,
        fields
          .replaceAll('`', '')
          .split(',')
          .map((f) => f.trim()),
        { name, unique: !!unique },
      );
    }
  }
}
