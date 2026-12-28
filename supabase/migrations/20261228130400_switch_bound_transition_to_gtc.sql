do $migration$
declare src text:=pg_get_functiondef('stop_guard.check_dispatch()'::regprocedure);
begin
 if strpos(src,'MANUAL_BOUND_TERMS_MISMATCH')=0 or
    strpos(src,'''time_in_force'',''FOK''')=0 then raise exception 'Unexpected approval version'; end if;
 execute replace(src,'''time_in_force'',''FOK''','''time_in_force'',''GTC''');
end $migration$;
