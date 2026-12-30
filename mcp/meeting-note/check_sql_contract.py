"""Verify the MCP SQL contract against a disposable, fully migrated database."""

import os

import psycopg

from meeting_sql import (
    COMMON_SQL_QUERIES,
    SAFE_SQL_CTES,
    SQL_SCHEMA,
    Workspace,
    _access_condition,
    _access_scope_expression,
    _build_sql_tool_query,
    _escape_psycopg_literal_percents,
    _normalize_sql_params,
    _validate_agent_sql,
)


def describe(conn, sql, params):
    workspace = Workspace("tester@example.com", "00000000-0000-4000-8000-000000000001", None, False, False)
    query = _validate_agent_sql(sql)
    bindings = _normalize_sql_params(params, query)
    bindings["sql_outer_limit"] = 0
    access = _access_condition(workspace, bindings, param_prefix="sql_access")
    scope = _access_scope_expression(workspace, "m", "sql_access")
    statement = _build_sql_tool_query(query, access, scope)
    return conn.execute(_escape_psycopg_literal_percents(statement), bindings).description


def main():
    if SAFE_SQL_CTES != SQL_SCHEMA.keys():
        raise AssertionError("MCP readable tables and SQL_SCHEMA disagree")
    with psycopg.connect(os.environ["MCP_TEST_DATABASE_URL"]) as conn:
        conn.execute("set transaction read only")
        conn.execute("set local role tape_mcp")
        for table, schema in SQL_SCHEMA.items():
            columns = describe(conn, f"select * from {table}", {})
            actual = {col.name: col.type_code for col in columns}
            expected = {
                col["name"]: conn.adapters.types[col["type"]].oid
                for col in schema["columns"]
            }
            if actual != expected or len(columns) != len(expected):
                raise AssertionError(f"{table} column types (OIDs): expected {expected}, got {actual}")
        for template in COMMON_SQL_QUERIES:
            describe(conn, template["sql"], template["params"])
        print(f"Verified {len(SQL_SCHEMA)} MCP tables and {len(COMMON_SQL_QUERIES)} query templates")


if __name__ == "__main__":
    main()
