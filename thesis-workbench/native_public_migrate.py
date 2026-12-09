"""Explicit, offline JSON-to-PeTeX public cutover through bounded control RPC.

The host never opens the isolated worker's accounts, files or Git objects.
The existing isolation generation owns credentials throughout the migration.
Only verified portable document snapshots/history cross its control channel.
"""
import argparse
import base64
import contextlib
import copy
import json
from pathlib import Path
import uuid

import collaboration
import document
import replica_sync as rs
import replica_versions as rv
import server
from local_runtime import user_dir, write_json
from replica_manager import Supervisor
from replica_transport import RemoteEndpoint
from workspace import replace_bytes


def journal_path():
    return user_dir()/"native-public-migration.json"


def persist(record):
    write_json(journal_path(),record)


def backup(record,path):
    path=Path(path)
    key=str(path)
    if key not in record["backups"]:
        record["backups"][key]=base64.b64encode(path.read_bytes()).decode("ascii") if path.is_file() else None
        persist(record)


def restore_configuration(record):
    for name,data in record["backups"].items():
        path=Path(name)
        if data is None:path.unlink(missing_ok=True)
        else:
            path.parent.mkdir(parents=True,exist_ok=True)
            replace_bytes(path,base64.b64decode(data,validate=True))


def pairs(values, pattern):
    result={}
    for value in values:
        key,sep,other=value.partition("=")
        if not sep or not rs.ID.fullmatch(key) or not pattern.fullmatch(other) or key in result:
            raise ValueError("Invalid or duplicate migration mapping")
        result[key]=other
    return result


def ordered(rows,parent=None):
    result=[]
    for row in rows:
        result.append({**row,"parent":parent})
        parent=row["id"]
    return result


def visible_legacy(endpoint, legacy_profile, ident):
    cat=endpoint.history_catalog()
    rows=cat["entries"]
    known={row["id"] for row in rows}
    rows=rows+[row for row in cat["pending"] if row["id"] not in known and (not rows or row["source"] not in rv.SYNTHETIC)]
    # An isolated worker is not an authority for a local administrator's
    # identity. Keep previously trusted history metadata only when its ID
    # matches the trusted, legacy master's history; sanitize other claims.
    trusted={}
    path=legacy_profile/"history"/(ident+".git")
    if path.is_dir():
        history=document.History(path,read_only=True)
        trusted={row["id"]:row for row in rv.Mirror(history).visible()}
    result=[]
    for row in rows:
        if row["id"] in trusted:
            original=trusted[row["id"]]
            row={**row,"author":original["author"],"authorId":original["authorId"],"time":original["time"],"message":original["message"],"source":original["source"]}
            result.append(rv.checked_entry(row))
        else:result.append(rv.checked_entry(row,public=True))
    return rv.checked_entries(result)


def example_snapshot(snapshot):
    # Legacy examples may serve the bundled swatch through Document.asset's
    # fallback without a registered image in the portable snapshot. Native
    # creation materializes this exact trusted built-in resource in Git.
    snapshot=copy.deepcopy(snapshot)
    name=document.EXAMPLE_IMAGE
    if name in rs.referenced_assets(snapshot["state"]) and name not in snapshot["images"]:
        snapshot["images"][name]=rs.file_hash(document.EXAMPLE_IMAGE_PATH)
    return rs.validate(snapshot,server.validate_document_state)


def example_master(old,ident):
    entry=user_dir()/"public-examples"/ident/"main.tex"
    snapshot=example_snapshot(old.read())
    if entry.is_file():
        doc=document.Document(entry,server.validate_document_state)
        endpoint=rs.document_endpoint(doc,user_dir()/"private-replica-resources"/ident,incoming_public=True)
        if endpoint.read()!=snapshot:raise ValueError("Existing native example differs from shared example")
    else:
        initial=copy.deepcopy(snapshot["state"])
        if not initial["title"]:initial.pop("title")
        initial["paragraphs"]=copy.deepcopy(snapshot["paragraphs"])
        initial["assets"]={};initial["assetHashes"]={}
        resources=user_dir()/"private-replica-resources"/ident
        resources.mkdir(parents=True,exist_ok=True)
        for name,digest in snapshot["images"].items():
            data=(document.EXAMPLE_IMAGE_PATH.read_bytes()
                  if name==document.EXAMPLE_IMAGE and digest==rs.file_hash(document.EXAMPLE_IMAGE_PATH)
                  else old.image(digest))
            data=rs.image_bytes(data,digest,name)
            target=resources/(digest+Path(name).suffix.lower())
            if not target.exists():replace_bytes(target,data)
            elif target.read_bytes()!=data:raise ValueError("Example resource collision")
            initial["assets"][name]=str(target);initial["assetHashes"][name]=digest
        doc=document.create_document(entry,server.validate_document_state,initial)
    endpoint=rs.document_endpoint(doc,user_dir()/"private-replica-resources"/ident,incoming_public=True)
    if endpoint.read()!=snapshot:raise ValueError("Native example conversion changed the portable state")
    server.record_workspace(doc.filename,activate=False,rid=doc.id)
    return doc.id


def migrate_history(old,new,local,legacy,ident,record):
    print("  Checking legacy history",flush=True)
    rows=visible_legacy(old,legacy,ident)
    local_cat=local.history_catalog()
    if local_cat["entries"]:raise ValueError("Native master already has shared history; explicit reconciliation required")
    native=local_cat["pending"]
    if not native or native[-1]["id"]!=local_cat["head"]:raise ValueError("Native master history is pending")
    head=native[-1]
    if {r["id"] for r in native}&{r["id"] for r in rows}:raise ValueError("Overlapping legacy/native history IDs")
    all_shared=ordered(rows+[head])
    print("  Importing",len(rows),"legacy versions",flush=True)
    ids=[row["id"] for row in rows]
    for start in range(0,len(ids),4):
        batch=ids[start:start+4]
        values=old.history_get(batch)
        local.history_put(values,old.history_image,legacy=True)
        # Send receiver-validated portable data (not the local Git objects).
        new.history_put(local.history_get(batch),local.history_image,legacy=True)
        print("  History",min(start+len(batch),len(ids)),"/",len(ids),flush=True)
    new.history_put(local.history_get([head["id"]]),local.history_image)
    new_cat=new.history_catalog()
    new.history_publish(new_cat["stamp"],all_shared)
    mirror=rv.Mirror(local.document.history)
    backup(record,mirror.path);backup(record,mirror.start_path)
    combined=ordered(native[:-1]+rows+[head])
    local.history_publish(local_cat["stamp"],combined)
    write_json(mirror.start_path,{"id":all_shared[0]["id"]})
    if local.history_shared_entries(combined,all_shared)!=all_shared:
        raise ValueError("Shared-history ordering mismatch")
    if new.history_catalog()["entries"]!=all_shared:
        raise ValueError("Candidate history publication mismatch")
    if local.history_get([head["id"]])!=new.history_get([head["id"]]):
        raise ValueError("Candidate history baseline mismatch")
    return len(all_shared)


def rollback(control,record):
    for ident in reversed(record["activationAttempts"]):
        candidate=record["candidates"][ident]
        control.call("native-rollback",id=ident,candidate=candidate["id"])
    for candidate in record["candidates"].values():
        control.call("native-abandon",id=candidate["id"],expected=candidate["token"])
    restore_configuration(record)
    record["phase"]="rolled-back";persist(record)
    print("ROLLBACK COMPLETE: legacy registrations and native settings restored",flush=True)


def locks(stack,legacy):
    for profile in (legacy,user_dir()):
        for filename in ("launch.lock","service.lock"):
            stack.enter_context(document.file_lock(profile/filename,timeout=3))


def run(legacy,mappings,examples,expected):
    profile=user_dir()
    if profile==legacy or not server.NATIVE_LOCAL_ONLY or not (legacy/"native-migration-freeze.json").is_file():
        raise ValueError("Use the independent native profile with a frozen legacy service")
    if (profile/"native-public.json").exists():raise ValueError("Native public service is already bound")
    if set(mappings)&set(examples) or set(expected)!=set(mappings)|set(examples):raise ValueError("Every legacy document needs an expected revision and exactly one destination")
    if len(set(mappings.values()))!=len(mappings):raise ValueError("Duplicate native destination")
    if journal_path().is_file():
        previous=json.loads(journal_path().read_bytes())
        if previous.get("phase")!="rolled-back":raise ValueError("Unresolved previous migration; inspect or roll back")
        journal_path().rename(journal_path().with_name("native-public-migration-"+uuid.uuid4().hex+".json"))
    runtime=legacy/"runtime"/"public-isolation"
    if not (runtime/"generation.json").is_file():raise ValueError("Existing public identity generation is missing")
    cfg=collaboration.validate_config(json.loads((legacy/"collaboration.json").read_bytes()))
    shared=set(json.loads((legacy/"document-sharing.json").read_bytes()))
    if not shared<=set(expected):raise ValueError("Unmapped previously shared documents")
    record={"version":1,"phase":"preparing","legacy":str(legacy),"config":cfg,"aliases":dict(mappings),"candidates":{},"activationAttempts":[],"backups":{},"historyCounts":{}}
    supervisor=Supervisor(runtime)
    with contextlib.ExitStack() as stack:
        locks(stack,legacy)
        persist(record)
        try:
            print("Starting existing isolation generation without public listener",flush=True)
            control=supervisor.start({**cfg,"enabled":False})
            status=control.call("status")
            if set(status["documents"])!=set(expected):raise ValueError("Legacy public catalog changed")
            account_ids=sorted(a["id"] for a in status["accounts"])
            if any(row["active"] for row in control.call("branch-list")["items"]):raise ValueError("Legacy user drafts still need review")
            for ident,revision in expected.items():
                info=control.call("native-migration-status",id=ident)
                if info["native"] or info["revision"]!=revision or info["active"]:raise rs.StaleReplica("Legacy document changed since final review")
            registry=document.registered_history_paths()
            for ident,local_id in mappings.items():
                if local_id not in registry or Path(registry[local_id]).name!="main.tex":raise ValueError("Unknown native destination")
            for ident in examples:
                record["aliases"][ident]=example_master(RemoteEndpoint(control,ident,"example.json",server.validate_document_state),ident)
            persist(record)
            registry=document.registered_history_paths()
            for ident,local_id in record["aliases"].items():
                print("Preparing",ident,flush=True)
                doc=document.Document(registry[local_id],server.validate_document_state)
                local=rs.document_endpoint(doc,profile/"private-replica-resources"/ident,incoming_public=True)
                desired=local.read()
                old=RemoteEndpoint(control,ident,"legacy.json",server.validate_document_state)
                candidate_id=uuid.uuid4().hex
                new=RemoteEndpoint(control,candidate_id,"Native paper",server.validate_document_state,native=True)
                record["candidates"][ident]={"id":candidate_id,"token":rs.token(desired)};persist(record)
                new.compare_and_swap(None,desired,local.image)
                if new.read()!=desired:raise ValueError("Candidate content mismatch")
                record["historyCounts"][ident]=migrate_history(old,new,local,legacy,ident,record)
                coordinator=rs.Coordinator(profile/"private-replica-sync",server.validate_document_state)
                backup(record,coordinator._path(ident))
                coordinator._save(ident,{"status":"synced","base":desired})
                persist(record)
            # No old registration changes until all new source/history is verified.
            record["phase"]="activating";persist(record)
            for ident,candidate in record["candidates"].items():
                record["activationAttempts"].append(ident);persist(record)
                control.call("native-activate",id=ident,candidate=candidate["id"],expected=expected[ident],candidateToken=candidate["token"],timeout=180)
                info=control.call("native-migration-status",id=ident)
                if not info["native"] or info["token"]!=candidate["token"]:raise ValueError("Cutover verification failed")
                print("Activated",ident,flush=True)
            status=control.call("status")
            if set(status["documents"])!=set(expected) or sorted(a["id"] for a in status["accounts"])!=account_ids:
                raise ValueError("Public document or account identities changed")
            for filename in ("document-sharing.json","document-replicas.json","collaboration.json","native-public.json"):
                backup(record,profile/filename)
            write_json(profile/"document-sharing.json",sorted(record["aliases"][i] for i in shared))
            write_json(profile/"document-replicas.json",sorted(record["aliases"].values()))
            collaboration.save_config(cfg)
            write_json(profile/"native-public.json",{"version":1,"runtimeRoot":str(runtime),"aliases":record["aliases"]})
            record["phase"]="committed";record["accountCount"]=len(account_ids);persist(record)
            print("CUTOVER COMPLETE",json.dumps({"documents":len(expected),"accounts":len(account_ids),"history":record["historyCounts"]}),flush=True)
        except BaseException:
            print("Migration failed; preserving old registrations",flush=True)
            if supervisor.running():
                try:rollback(supervisor.control,record)
                except BaseException:
                    record["phase"]="rollback-required";persist(record)
                    raise
            else:
                restore_configuration(record);record["phase"]="rolled-back";persist(record)
            raise
        finally:supervisor.stop()


def undo(legacy):
    record=json.loads(journal_path().read_bytes())
    if Path(record["legacy"])!=legacy or record["phase"] not in ("committed","rollback-required","activating","preparing"):
        raise ValueError("No rollbackable migration")
    supervisor=Supervisor(legacy/"runtime"/"public-isolation")
    with contextlib.ExitStack() as stack:
        locks(stack,legacy)
        try:
            control=supervisor.start({**record["config"],"enabled":False})
            rollback(control,record)
        finally:supervisor.stop()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-profile",type=Path,required=True)
    parser.add_argument("--map",action="append",default=[])
    parser.add_argument("--example",action="append",default=[])
    parser.add_argument("--expected",action="append",default=[])
    parser.add_argument("--rollback",action="store_true")
    args=parser.parse_args()
    if args.rollback:undo(args.legacy_profile.resolve())
    else:
        if any(not rs.ID.fullmatch(i) for i in args.example):raise ValueError("Invalid example ID")
        run(args.legacy_profile.resolve(),pairs(args.map,rs.ID),args.example,pairs(args.expected,rs.HASH))


if __name__=="__main__":main()
