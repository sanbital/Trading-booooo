-- Isolated PostgreSQL fixture only. No gateway, runner or exchange calls.
begin;
do $test$
declare
  key_id text:='tb-manual-test00001';
  p jsonb:='{"market":"b:TEST","frames":{"15m":{"closed":"2026-01-01 00:00","resistance":105}},"plan":{"side":"SHORT","stop":106,"stop_evidence":{"stop":106,"method":"structure_first_v1","training_n":70,"candle":"2026-01-01 00:00"}}}';
  a jsonb:='{"market":"TESTUSDT","type":"LIMIT_MAKER","identifier":"tb-manual-test00001","position_side":"SHORT","position_effect":"OPEN","stop_price":106}';
  b jsonb:='{"market":"TESTUSDT","type":"REPLACE_SHORT_EXITS","identifier":"tb-manual-test00002","position_side":"SHORT","position_effect":"CLOSE","stop_price":106,"basis":95,"quantity":80,"previous":[{"type":"STOP_MARKET","identifier":"tb-msl-test00001","price":106}]}';
  cmd jsonb:='{"action":"create_order","manual_order":true,"exchange":"binance_futures"}';
  ref uuid:=gen_random_uuid();

begin
  if has_table_privilege('service_role','stop_guard.approvals','insert')
    or has_table_privilege('service_role','public.precision_policies','update')
    or has_table_privilege('anon','stop_guard.approvals','select') then
    raise exception 'unsafe role grant';
  end if;
  begin
    update public.precision_policies set policy=policy where version='precision-1.1.0';
    raise exception 'policy mutable';
  exception when raise_exception then if sqlerrm<>'STOP_POLICY_APPEND_ONLY' then raise; end if; end;
  begin
    insert into public.precision_policies values('weaker','{"version":"weaker","authority":{"execution":"manual_only","automatic_orders":false}}',now());
    raise exception 'weak rule accepted';
  exception when raise_exception then if sqlerrm<>'STOP_POLICY_DOWNGRADE' then raise; end if; end;
  insert into public.precision_runs(run_id,policy_version,code_sha,as_of,valid_until,status,report)
    values('test-old','precision-1.1.0',repeat('a',40),now()-interval '10 min',now()+interval '30 min','HOLD',
    jsonb_build_object('candidates',jsonb_build_array(p)));
  insert into public.manual_order_dispatches(identifier,exchange,command)
    values(key_id,'binance_futures',cmd||jsonb_build_object('order',a));
  b:=b||jsonb_build_object('expires',floor(extract(epoch from now())*1000+300000)::bigint);
  insert into public.manual_order_dispatches(identifier,exchange,command)
    values(b->>'identifier','binance_futures',cmd||jsonb_build_object('order',b));
  b:=b||'{"identifier":"tb-manual-test00003","stop_price":104}';
  for i in 1..2 loop
    begin
      insert into public.manual_order_dispatches(identifier,exchange,command)
        values(b->>'identifier','binance_futures',cmd||jsonb_build_object('order',b));
      raise exception 'unapproved order';
    exception when raise_exception then if sqlerrm<>'STOP_CHANGE_NOT_APPROVED' then raise; end if; end;
    b:=b||jsonb_build_object('stop_approval',ref);
  end loop;
  p:=jsonb_set(jsonb_set(jsonb_set(p,'{plan,stop}','104'),'{plan,stop_evidence,stop}','104'),'{frames,15m,closed}','"2026-01-01 00:15"');
  for i in 1..2 loop
    if i=2 then
      p:=jsonb_set(p,'{frames,15m,resistance}','103');
      ref:=gen_random_uuid();
      b:=b||jsonb_build_object('stop_approval',ref);
    end if;
    insert into public.precision_runs(run_id,policy_version,code_sha,as_of,valid_until,status,report)
      values('test-new'||i,'precision-1.1.0',repeat('a',40),now()-interval '1 min',now()+interval '30 min','HOLD',
      jsonb_build_object('candidates',jsonb_build_array(p)));
    insert into stop_guard.approvals(id,instruction_ref,previous_run,updated_run,reason,approved_order)
      values(ref,'fixture-only-'||i,'test-old','test-new'||i,'confirmed lower resistance',b);
    begin
      insert into public.manual_order_dispatches(identifier,exchange,command)
        values(b->>'identifier','binance_futures',cmd||jsonb_build_object('order',b));
      if i=1 then raise exception 'no structure change'; end if;
    exception when raise_exception then if i<>1 or sqlerrm<>'STOP_STRUCTURE_UNCHANGED' then raise; end if; end;
  end loop;
  begin
    insert into public.manual_order_dispatches(identifier,exchange,command)
      values(b->>'identifier','binance_futures',cmd||jsonb_build_object('order',b));
    raise exception 'replayed';
  exception when unique_violation then null; end;
  begin
    b:=b||'{"identifier":"tb-manual-test00004","quantity":81}';
    insert into public.manual_order_dispatches(identifier,exchange,command)
      values(b->>'identifier','binance_futures',cmd||jsonb_build_object('order',b));
    raise exception 'approval changed';
  exception when raise_exception then if sqlerrm<>'STOP_CHANGE_NOT_APPROVED' then raise; end if; end;
end $test$;
rollback;
