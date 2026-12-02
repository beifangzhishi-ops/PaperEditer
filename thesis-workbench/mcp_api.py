"""Stateless MCP Streamable HTTP adapter over the shared document core."""
import difflib
import json
from pathlib import Path

from document import content, objects, object_value, revision
import export_jobs
import collaboration

PROTOCOLS = ('2025-11-25', '2025-06-18', '2025-03-26')
TEXT = {'type': 'string'}
NUMBER = {'type': 'integer'}
BOOL = {'type': 'boolean'}
DOC = {'document': TEXT}


def tool(name, description, properties=None, required=(), scoped=True):
    props = {**(DOC if scoped else {}), **(properties or {})}
    return {'name': name, 'description': description, 'inputSchema': {
        'type': 'object', 'properties': props,
        'required': (['document'] if scoped else []) + list(required), 'additionalProperties': False}}


TOOLS = [
    tool('documents', 'List registered shared documents and their opaque IDs.', scoped=False),
    tool('status', 'Read current document revision and latest commit.', {}),
    tool('list', 'List stable object IDs. Use the returned revision for edits.', {'space': {'type':'string','enum':['thesis','blocks']}}),
    tool('search', 'Search document objects for text.', {'query':TEXT,'space':{'type':'string','enum':['thesis','blocks']}}, ('query',)),
    tool('read', 'Read an object by stable ID; optionally from a historical commit.', {'id':TEXT,'version':TEXT}, ('id',)),
    tool('edit', 'Apply an atomic batch of content operations. Read the revision first. Supported operations: create, update, move, bind, delete.', {'revision':TEXT,'operations':{'type':'array','items':{'type':'object'},'minItems':1,'maxItems':1000},'message':TEXT}, ('revision','operations')),
    tool('history', 'List commits with author, timestamp, and optional object filter.', {'id':TEXT,'offset':NUMBER,'limit':NUMBER}),
    tool('diff', 'Compare a commit against current or another commit.', {'version':TEXT,'other':TEXT,'object':TEXT}, ('version',)),
    tool('tag', 'Name or clear a historical version tag.', {'version':TEXT,'name':TEXT,'clear':BOOL,'revision':TEXT}),
    tool('restore', 'Restore a document or object from history as a new revision.', {'version':TEXT,'revision':TEXT,'object':TEXT}, ('version','revision')),
    tool('export_list', 'List shared document exports and available templates.'),
    tool('export_start', 'Start a background PDF, LaTeX or document bundle export.', {'format':{'type':'string','enum':['pdf','latex','bundle']},'revision':TEXT,'template':TEXT,'mapping':{'type':'object'}}, ('format','revision')),
    tool('export_status', 'Check an export job; complete jobs include a download URL (use Bearer key).', {'job':TEXT}, ('job',)),
    tool('export_cancel', 'Cancel an export job.', {'job':TEXT}, ('job',)),
]
SCHEMAS = {x['name']:x['inputSchema'] for x in TOOLS}
PUBLIC_OPS = {'create','update','move','bind','delete'}


def validate_operations(operations):
    if not isinstance(operations,list) or any(not isinstance(op,dict) or op.get('op') not in PUBLIC_OPS for op in operations):
        raise ValueError('Only content operations are available through the public service')


def listing(state, space=None, query=None):
    rows=[]
    for obj in objects(state):
        if space and obj['space']!=space:continue
        body=obj.pop('body')
        if query is not None:
            haystack=obj.get('title','')+'\n'+body
            pos=haystack.casefold().find(query.casefold())
            if pos<0:continue
            obj['excerpt']=haystack[max(0,pos-80):pos+len(query)+120]
        rows.append(obj)
    return {'revision':state['revision'],'items':rows}


def difference(a,b,version,other=None,object_id=None):
    if object_id:a,b=object_value(a,object_id),object_value(b,object_id)
    else:a,b=content(a),content(b)
    return {'diff':''.join(difflib.unified_diff(json.dumps(a,ensure_ascii=False,indent=2).splitlines(True),json.dumps(b,ensure_ascii=False,indent=2).splitlines(True),fromfile=version,tofile=other or 'current'))}


def call(name,args,catalog,get_doc,lock,notify):
    schema=SCHEMAS.get(name)
    if not schema:raise ValueError('Unknown tool')
    if not isinstance(args,dict) or set(schema['required'])-set(args) or set(args)-set(schema['properties']):raise ValueError('Invalid tool arguments')
    types={'string':str,'integer':int,'boolean':bool,'array':list,'object':dict}
    for k,v in args.items():
        rule=schema['properties'][k]
        if type(v) is not types[rule['type']] or ('enum' in rule and v not in rule['enum']):raise ValueError('Invalid argument: '+k)
    with lock:
        if name=='documents':return {'items':[{'id':i,'name':Path(p).name} for i,p in catalog().items()]}
        doc=get_doc(args['document'])
        if name=='status':
            history=doc.history_list(0,1)['items']
            return {'document':doc.id,'name':doc.filename.name,'revision':doc.state()['revision'],'head':history[0] if history else None}
        if name in ('list','search'):return listing(doc.state(),args.get('space'),args.get('query'))
        if name=='read':
            past=args.get('version');state=doc.history_item(past) if past else doc.state()
            value=object_value(state,args['id'])
            if value is None:raise ValueError('Object not found')
            return {'revision':revision(state) if past else state['revision'],'value':value}
        if name=='history':return doc.history_list(max(0,args.get('offset',0)),min(200,max(1,args.get('limit',100))),args.get('id'))
        if name=='diff':return difference(doc.history_item(args['version']),doc.history_item(args['other']) if args.get('other') else doc.state(),args['version'],args.get('other'),args.get('object'))
        if name=='tag':return {'tag':doc.tag(args.get('version'),args.get('name'),args.get('clear',False),args.get('revision') or (None if args.get('version') else doc.state()['revision']))}
        if name in ('edit','restore'):
            if name=='edit':
                validate_operations(args['operations']);code,result=doc.edit(args['operations'],args['revision'],args.get('message'))
            else:code,result=doc.restore(args['version'],args['revision'],args.get('object'))
            if code!=200:return {'error':result.get('error','Conflict'),**result}
            if result['revision']!=args['revision']:notify()
            return result
        if name=='export_list':return export_jobs.listing(doc.id,str(doc.filename))
        if name=='export_start':
            return export_jobs.start_document(doc,args['revision'],args['format'],args.get('template'),args.get('mapping'))
        if name in ('export_status','export_cancel'):
            job=(export_jobs.status if name=='export_status' else export_jobs.cancel)(args['job'],doc.id)
            if not job:raise ValueError('Export job not found')
            if job['state']=='complete':job['downloadUrl']=collaboration.config()['publicUrl']+'/api/exports/download/'+job['id']+'?workspace='+doc.id
            return job
    raise ValueError('Unknown tool')


def dispatch(payload,catalog,get_doc,lock,notify):
    def response(result=None,error=None):
        value={'jsonrpc':'2.0','id':payload.get('id') if isinstance(payload,dict) else None}
        value['error' if error else 'result']=error or result
        return 200,value
    if not isinstance(payload,dict) or payload.get('jsonrpc')!='2.0' or not isinstance(payload.get('method'),str):
        return response(error={'code':-32600,'message':'Invalid Request'})
    method=payload['method'];params=payload.get('params',{})
    if 'id' not in payload:return 202,None
    if not isinstance(params,dict):return response(error={'code':-32602,'message':'Invalid params'})
    if method=='initialize':
        requested=params.get('protocolVersion')
        return response({'protocolVersion':requested if requested in PROTOCOLS else PROTOCOLS[0],'capabilities':{'tools':{'listChanged':False}},'serverInfo':{'name':'PaperEditer','version':'1.0.0'},'instructions':'Use documents, then list/search/read to obtain document IDs and revisions. Edits are atomic and attributed to your account.'})
    if method=='ping':return response({})
    if method=='tools/list':return response({'tools':TOOLS})
    if method=='tools/call':
        try:
            result=call(params.get('name'),params.get('arguments',{}),catalog,get_doc,lock,notify)
            failed=bool(result.get('error'))
        except Exception as exc:
            result={'error':str(exc)};failed=True
        return response({'content':[{'type':'text','text':json.dumps(result,ensure_ascii=False)}],'isError':failed})
    return response(error={'code':-32601,'message':'Method not found'})
