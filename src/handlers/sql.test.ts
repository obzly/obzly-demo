import { afterEach, describe, expect, it, vi } from 'vitest';

import { DemoError } from '../router';
import { resetDemo } from '../store';
import { PROJECT_ID } from '../world';
import { call, routerWith } from './admin.testkit';
import { register as bootstrap } from './bootstrap';
import { registerSql, toCell, validateSql } from './sql';
import { resetFakeSql, setSqlResult } from './sql.testkit';

vi.mock('../lib/duckdb', async () => (await import('./sql.testkit')).fakeDuckDB);

const router = routerWith(bootstrap, registerSql);

afterEach(() => {
  resetFakeSql();
  resetDemo();
});

describe('demo SQL mode', () => {
  it('returns DECIMAL values as numbers and UUID values as text (v1.2.5)', async () => {
    // Arrow hands a DECIMAL as its unscaled integer: 12.34 in DECIMAL(10,2) is 1234.
    const decimal = (scale: number) => ({ typeId: 7, scale, toString: () => 'Decimal' });
    setSqlResult({
      columns: [
        { name: 'avg_ms', type: decimal(2) as unknown as string },
        { name: 'ratio', type: decimal(4) as unknown as string },
        { name: 'id', type: 'Utf8' },
      ],
      rows: [
        ['1234', '-25', '5b1c3c1e-1111-4222-8333-444455556666'],
        ['7', '10000', null],
      ],
    });
    const result = await call<{ rows: unknown[][] }>(
      router,
      'POST',
      `/logs/query/execute-sql/${PROJECT_ID}`,
      { sql: 'SELECT avg(1)::DECIMAL(10,2) AS avg_ms FROM logs' },
    );
    expect(result.rows).toEqual([
      [12.34, -0.0025, '5b1c3c1e-1111-4222-8333-444455556666'],
      [0.07, 1, null],
    ]);
    expect(toCell(5n, false)).toBe(5);
  });

  it("refuses DuckDB's catalog views and settings functions, like the Site", () => {
    const refused = (sql: string) => {
      try {
        validateSql(sql);
      } catch (error) {
        expect(error).toBeInstanceOf(DemoError);
        return (error as DemoError).message;
      }
      return undefined;
    };
    expect(refused('SELECT * FROM information_schema.tables')).toBe(
      'invalid query: query reads "information_schema.tables": only table logs can be queried',
    );
    expect(refused('SELECT name FROM pg_settings')).toBe(
      'invalid query: query reads "pg_settings": only table logs can be queried',
    );
    expect(refused("SELECT current_setting('temp_directory')")).toBe(
      'invalid query: query calls a disallowed function "current_setting"',
    );
    expect(refused('SELECT * FROM duckdb_settings()')).toMatch(
      /disallowed function "duckdb_settings"/,
    );
    expect(
      refused(
        "WITH recent AS (SELECT * FROM logs) SELECT level, count(*) FROM recent WHERE message LIKE '%pg_settings%' GROUP BY 1",
      ),
    ).toBeUndefined();
  });
});
