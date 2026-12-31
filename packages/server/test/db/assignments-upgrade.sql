DO $seed$
DECLARE
 org uuid := gen_random_uuid();
 ws uuid := gen_random_uuid();
 member_id uuid := gen_random_uuid();
 old_id uuid := gen_random_uuid();
 paused_id uuid := gen_random_uuid();
 agent uuid := gen_random_uuid();
 v uuid := gen_random_uuid();
 a uuid := gen_random_uuid();
 r uuid := gen_random_uuid();
 act uuid := gen_random_uuid();
 receipt uuid := gen_random_uuid();
 speaker uuid := gen_random_uuid();
 revision uuid := gen_random_uuid();
 account uuid := gen_random_uuid();
 contact uuid := gen_random_uuid();
 session uuid := gen_random_uuid();
BEGIN
 INSERT INTO organizations(id,name) VALUES(org,'Example');
 INSERT INTO workspaces(id,organization_id,slug,name) VALUES(ws,org,ws::text,'Example');
 INSERT INTO users(id,name,email) VALUES(member_id,'Test owner',member_id::text||'@example.test');
 INSERT INTO organization_members(organization_id,user_id,role) VALUES(org,member_id,'member');
 INSERT INTO workspace_members(organization_id,workspace_id,user_id,role) VALUES(org,ws,member_id,'admin');
 INSERT INTO job_plans(id,workspace_id,kind,created_by) VALUES(old_id,ws,'shared','{}'),(agent,ws,'agent','{}');
 INSERT INTO job_plan_versions(workspace_id,plan_id,number,name,goal,completion_criteria,source,
  source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,approved_by,approved_at)
 VALUES(ws,old_id,1,'Old','Follow up','Done','source','digest','2','{}','{}','{}','{}','{}','{}',now());
 UPDATE job_plans SET status='active',active_version_id=(select id from job_plan_versions where plan_id=old_id) where id=old_id;
 INSERT INTO job_plans(id,workspace_id,kind,created_by) VALUES(paused_id,ws,'shared','{}');
 INSERT INTO job_plan_versions(workspace_id,plan_id,number,name,goal,completion_criteria,source,
  source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,approved_by,approved_at)
 VALUES(ws,paused_id,1,'Old','Follow up','Done','source','digest','2','{}','{}','{}','{}','{}','{}',now());
 UPDATE job_plans SET status='paused',active_version_id=(select id from job_plan_versions where plan_id=paused_id) where id=paused_id;
 INSERT INTO job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
  input_schema,grant_ceiling,limits,created_by,definition,member_user_id)
 VALUES(v,ws,agent,1,'Follow up','Assignment','Finish','{}','{}','{"maxRuns":10,"maxDays":5,"maxSends":2,"runSeconds":60}','{}','{"instructions":"Follow up"}',member_id);
 INSERT INTO job_plan_versions(workspace_id,plan_id,number,name,goal,completion_criteria,
  input_schema,grant_ceiling,limits,created_by,definition,member_user_id)
 VALUES(ws,agent,2,'Pending','Assignment','Finish','{}','{}','{"maxRuns":10,"maxDays":5,"maxSends":2,"runSeconds":60}','{}','{"instructions":"Pending"}',member_id);
 UPDATE job_plans SET status='active',active_version_id=v,pending_version_id=(select id from job_plan_versions where plan_id=agent and number=2) where id=agent;
 INSERT INTO jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,started_by,expires_at,limits,
   conversation_summary,model_finish,handover,takeover_needed_at,next_run_at)
 VALUES(a,ws,agent,'agent',v,'occurrence','{"goal":"Keep going"}','waiting',jsonb_build_object('basis','member','principalUserId',member_id,
   'questionRecipientUserId',member_id,'trigger',false,'scopes',jsonb_build_array('read','write'),
   'records','[]'::jsonb,'accounts','[]'::jsonb,'tools','[]'::jsonb,'functions','[]'::jsonb,'model',true),
   jsonb_build_object('type','user','id',member_id,'name','Test owner'),now()+interval '1 day','{"maxRuns":10,"maxDays":5,"maxSends":2,"runSeconds":60}',
   '{"text":"Earlier"}','{"outcome":"saved"}','{"reason":"review"}',now(),now());
 INSERT INTO jobs(workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,started_by,expires_at,limits)
 SELECT ws,old_id,'shared',id,'occurrence','{}','waiting','{}','{}',now()+interval '1 day','{}' FROM job_plan_versions WHERE plan_id=old_id;
 UPDATE jobs SET runs_started=1 WHERE id=a;
 INSERT INTO job_runs(id,workspace_id,job_id,number,state,retry_until,available_at,claimed_at,finished_at,notes_at_claim,cause,cause_depth)
 VALUES(r,ws,a,1,'settled',now(),now(),now(),now(),'{}','[]',0);
 INSERT INTO job_actions(id,workspace_id,job_id,first_run_id,intent_key,request_hash,operation,kind,effect_class,created_by,request,status)
 VALUES(act,ws,a,r,'sample','digest','email_send','agent_tool','send','{}','{}','unknown');
 INSERT INTO job_questions(workspace_id,job_id,question,recipient_user_id) VALUES(ws,a,'When?',member_id);
 INSERT INTO job_wakeups(workspace_id,job_id,at,reason) VALUES(ws,a,now(),'due');
 INSERT INTO job_threads(workspace_id,job_id,account_id,provider_thread_id,provider,first_action_id)
 VALUES(ws,a,account,'synthetic','resend',act);
 INSERT INTO job_delivery_receipts(id,workspace_id,plan_id,source_kind,source_scope,source_id,request_hash,disposition,result_job_id)
 VALUES(receipt,ws,agent,'start','test','start','digest','started',a);
 INSERT INTO job_inbox(workspace_id,plan_id,job_id,receipt_id,seq,kind,payload)
 VALUES(ws,agent,a,receipt,1,'member','{"text":"Continue"}');
 INSERT INTO agent_sessions(workspace_id,kind,owner,tools,system_blocks,limits,automation_plan_ids)
 VALUES(ws,'chat','{}','[]','[]','{}',array[agent,old_id]);
 INSERT INTO agent_sessions(id,workspace_id,kind,owner,tools,system_blocks,limits)
 VALUES(session,ws,'task','{}','[]','[]','{}');
 INSERT INTO agent_tasks(session_id,workspace_id,task_key,caller_kind,mode,state,tool_groups,output_schema,expires_at,installation_id,extension_job_id)
 VALUES(session,ws,'example','extension','run','queued','[]','{}',now()+interval '1 hour',gen_random_uuid(),gen_random_uuid());
 INSERT INTO voice_agents(id,workspace_id,name) VALUES(speaker,ws,'Phone');
 INSERT INTO voice_agent_versions(id,workspace_id,agent_id,definition,published_by) VALUES(revision,ws,speaker,'{}','{}');
 UPDATE voice_agents SET active_version_id=revision WHERE id=speaker;
 INSERT INTO customer_conversations(workspace_id,agent_id,version_id,status,channel,admission_expires_at,deadline,model,provider_call_sid)
 VALUES(ws,speaker,revision,'logged','voice',now(),now(),'{}','synthetic-call'),(ws,speaker,revision,'ended','text',now(),now(),'{}',NULL);
 INSERT INTO customer_conversations(workspace_id,preview_by,preview_definition,status,channel,admission_expires_at,deadline,model)
 VALUES(ws,'{}','{}','ended','voice',now(),now(),'{}');
 INSERT INTO automation_requests(workspace_id,owner_id,origin,title,intent,revision)
 VALUES(ws,member_id,'{}','Sample','{}',gen_random_uuid());
 INSERT INTO object_types(id,workspace_id,universal_id,owner,status,name_singular,name_plural,label_singular,label_plural,created_by)
 VALUES(contact,ws,gen_random_uuid(),'{}','active','item','items','Item','Items','{}');
 INSERT INTO records(id,workspace_id,object_type_id,created_by,updated_by)
 VALUES(account,ws,contact,'{}','{}');
 INSERT INTO job_watches(workspace_id,job_id,record_id,reason,seen_change_id) VALUES(ws,a,account,'changed',0);
 INSERT INTO customer_numbers(id,workspace_id,number,provider,provider_id,assigned_by)
 VALUES(contact,ws,'+1'||'20255501'||'00','twilio','fake','{}');
 INSERT INTO customer_conversations(workspace_id,from_number_id,status,channel,admission_expires_at,deadline,model,provider_call_sid)
 VALUES(ws,contact,'missed','voice',now(),now(),'{}','fake-missed');
 INSERT INTO ai_usage(workspace_id,kind,job_id,attempt,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,usage,partial)
 VALUES(ws,'job',a,1,'test',42,10,0,0,'{}',false);
 INSERT INTO ai_usage(workspace_id,kind,customer_conversation_id,attempt,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,usage,partial)
 SELECT ws,'voice_agent',id,1,'test',21,11,0,0,'{}',false FROM customer_conversations WHERE channel='text';
 INSERT INTO model_calls(workspace_id,owner_kind,owner_id,attempt,provider,started_at,outcome)
 VALUES(ws,'job',r,1,'example',now(),'started');
 INSERT INTO automation_request_steps(workspace_id,request_id,owner_id,operation,key,revision,actor,result,payload_digest)
 SELECT ws,id,member_id,'setup','operation',automation_requests.revision,'{}','{}','example' FROM automation_requests;
 INSERT INTO feature_build_drafts(id,workspace_id,series_id,feature,review_scope,preparing_actor,title,definition,expires_at)
 VALUES(speaker,ws,speaker,'voice_agent','workspace','{}','Sample','{}',now()+interval '1 hour');
END
$seed$;
