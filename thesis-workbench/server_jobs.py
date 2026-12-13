"""Native save scheduling, source observation and incremental history indexing."""
import time
from concurrent.futures import ThreadPoolExecutor

def drain_native_jobs(wake,condition,active):
    """Called after stopping() is set, before flushing accepted sources."""
    wake.set()
    with condition:
        if not condition.wait_for(lambda:not active,timeout=60):
            raise RuntimeError("Native save jobs did not stop")


def run_native_jobs(exit_event,stopping,registry_lock,resident_documents,background_resident,notify_change,wake,condition,active):
    """Dispatch due account writes independently of periodic source discovery.

    The dispatcher reads only in-memory deadlines. A single in-flight job
    per document preserves ordering; a bounded pool limits disk contention.
    """
    retry={}
    errors={}

    def work(doc):
        with background_resident(doc) as valid:
            if not valid or stopping():return
            deadline=doc.native_job_deadline()
            if deadline is None or deadline>time.monotonic():return
            before=(doc._known_head,doc._native_asset_versions,doc._native_generation)
            try:
                doc.scan(lock_timeout=0)
            finally:
                if (doc._known_head,doc._native_asset_versions,doc._native_generation)!=before:
                    notify_change()

    def finished(doc,future):
        with condition:
            try:
                future.result()
                retry.pop(doc,None)
                errors.pop(doc,None)
            except TimeoutError:
                retry[doc]=time.monotonic()+.1
            except Exception as exc:
                retry[doc]=time.monotonic()+1
                if errors.get(doc)!=str(exc):
                    errors[doc]=str(exc)
                    print("Native save job:",doc.id,type(exc).__name__,flush=True)
            finally:
                active.discard(doc)
                condition.notify_all()
                wake.set()

    with ThreadPoolExecutor(max_workers=4,thread_name_prefix="native-save") as pool:
        while not exit_event.is_set():
            wake.clear()
            delay=.2  # discover new resident documents even without a wake
            if not stopping():
                # Do not wait behind a long-running registry operation.
                if registry_lock.acquire(blocking=False):
                    try:
                        docs=[d for d in resident_documents() if d._native_buffer and d._account_replica]
                    finally:
                        registry_lock.release()
                    with condition:
                        for old in list(retry):
                            if old not in docs and old not in active:
                                retry.pop(old,None);errors.pop(old,None)
                        now=time.monotonic()
                        due=[]
                        for doc in docs:
                            doc._native_job_wake=wake
                            if doc in active:continue
                            deadline=doc.native_job_deadline()
                            if deadline is None:continue
                            deadline=max(deadline,retry.get(doc,0))
                            if deadline<=now:due.append((deadline,doc))
                            else:delay=min(delay,deadline-now)
                        for _,doc in sorted(due,key=lambda row:row[0]):
                            if stopping() or exit_event.is_set() or len(active)>=4:break
                            active.add(doc)
                            future=pool.submit(work,doc)
                            future.add_done_callback(lambda f,d=doc:finished(d,f))
                    docs.clear();due.clear();doc=None
            wake.wait(delay)


def scan_workspaces(exit_event,stopping,registry_lock,resident_documents,background_resident,evict_idle_native,notify_change):
    # Do not depend on an open browser. Observe the active document while the
    # service runs; failures are logged without overwriting invalid content.
    errors={}
    next_scan={}
    while not exit_event.is_set():
        for ident in evict_idle_native():
            errors.pop(ident,None)
            next_scan.pop(ident,None)
        with registry_lock:
            documents=resident_documents()
        for doc in documents:
            if stopping():break
            # Account source and history are scheduled only when pending.
            # External committed changes enter through the sync layer.
            if doc._native_buffer and doc._account_replica:continue
            with background_resident(doc) as valid:
                if not valid:continue
                now=time.monotonic()
                key=(doc.id,str(doc.lockpath))
                due=next_scan.get(key,0)
                if not (doc.native_scan_due(now,due) if doc._native_buffer else now>=due):continue
                next_scan[key]=now+2
                before=(doc._known_head,doc._native_asset_versions,getattr(doc,"_native_generation",0))
                try:
                    doc.scan(lock_timeout=0)
                    errors.pop(key,None)
                except TimeoutError:pass
                except Exception as exc:
                    if errors.get(key)!=str(exc):
                        errors[key]=str(exc)
                        print('Document scan:',exc,flush=True)
                finally:
                    if (doc._known_head,doc._native_asset_versions,getattr(doc,"_native_generation",0))!=before:notify_change()
        delay=.2 if any(d._native_buffer and not d._account_replica for d in documents) else 2
        documents.clear();doc=None
        exit_event.wait(delay)

def warm_history_indexes(exit_event,stopping,registry_lock,resident_documents,background_resident):
    # Independent of the document scan and all write locks. Yield between
    # bounded batches; opened collaboration documents share the same cache.
    errors = {}
    while not exit_event.is_set():
        from petex import flush_editor_checks
        flush_editor_checks()
        with registry_lock:
            documents = resident_documents()
        pending = False
        for doc in documents:
            if stopping():break
            with background_resident(doc) as valid:
                if not valid:
                    errors.pop(doc.id,None)
                    continue
                try:
                    if doc._native_buffer:doc.history.warm_browser_history(prewarm=True)
                    pending = doc.history.warm_history() or pending
                    errors.pop(doc.id, None)
                except Exception as exc:
                    if errors.get(doc.id) != str(exc):
                        errors[doc.id] = str(exc)
                        print('History index:', exc, flush=True)
        errors={ident:error for ident,error in errors.items() if any(d.id==ident for d in documents)}
        documents.clear();doc=None
        exit_event.wait(.2 if pending else 1)
