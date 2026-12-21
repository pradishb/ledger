-- Raw SQL for the ledger MCP server (mcp/). Only the service role can call it; it runs as the
-- function owner (postgres), so it can read and change anything. Not reachable with the anon key
-- or a signed-in user's token.
--
-- Queries that return rows (SELECT / WITH / VALUES / TABLE, or INSERT/UPDATE/DELETE ... RETURNING)
-- come back as a JSON array of rows. Anything else is executed and returns {"rows_affected": n}.

create or replace function public.mcp_exec_sql(q text)
returns jsonb
language plpgsql
security definer
set search_path = public
set statement_timeout = '60s'
as $$
declare
  body text := regexp_replace(q, ';\s*$', '');
  r jsonb;
  n bigint;
begin
  if body ~* '^\s*(select|with|values|table)\M' or body ~* '\mreturning\M' then
    execute format('with _q as (%s) select coalesce(jsonb_agg(to_jsonb(_q)), ''[]''::jsonb) from _q', body) into r;
    return r;
  end if;
  execute body;
  get diagnostics n = row_count;
  return jsonb_build_object('rows_affected', n);
end;
$$;

revoke execute on function public.mcp_exec_sql(text) from public, anon, authenticated;
grant execute on function public.mcp_exec_sql(text) to service_role;
