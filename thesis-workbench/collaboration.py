"""Account identity, credentials and settings for the isolated public listener."""
import contextlib
import contextvars
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
import uuid
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from local_runtime import user_dir, write_json

ACTOR = contextvars.ContextVar('paperediter_actor', default=None)
ADMIN_ID = 'admin'
SESSION_COOKIE = 'paperediter_session'
SESSION_SECONDS = 365 * 86400
ITERATIONS = 600000
DEFAULT_AI_RULES = '阅读正文时同时查看关联批注。仅阅读无需回复；形成实质性分析、建议、决定或处理结果时，在原批注正文开头以“AI：”添加简洁回复，最新回复置顶，以空行分隔并完整保留原文及此前讨论，不重复回复。依据批注修改正文时，将正文修改与原批注回复放在同一 revision 校验的原子 edit 批次中。回复如实说明实际修改、未采纳理由、剩余问题或阻碍。未经用户要求不删除批注。\n\n当已有图片有助于表达正文、方案或提案时，主动插入实际图片，而不是仅列出图片名称、路径或 ID。\n\nLaTeX 公式中的正体文字使用 \\mathrm{...}，不用 \\rm。'
MAX_AI_RULES = 32768
DEFAULTS = {'enabled': False, 'port': 8766, 'publicUrl': '', 'adminName': '管理员', 'anonymousEnabled': False, 'aiRules': DEFAULT_AI_RULES}
LOCK = threading.RLock()


def config_path():
    return user_dir() / 'collaboration.json'


def username(value):
    if not isinstance(value, str):
        raise ValueError('Invalid username')
    value = unicodedata.normalize('NFKC', value).strip()
    if not 1 <= len(value) <= 64 or any(c in '<>\r\n\x00' or unicodedata.category(c).startswith('C') for c in value):
        raise ValueError('Invalid username')
    return value


def validate_url(url):
    if not isinstance(url, str) or len(url) > 512:
        raise ValueError('Invalid external URL')
    url = url.rstrip('/')
    if url:
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or not re.fullmatch(r'(?:/[A-Za-z0-9_-]+)*', parsed.path) or parsed.query or parsed.fragment or any(c.isspace() for c in url):
            raise ValueError('External URL must be HTTPS with an optional service path')
        _ = parsed.port
    return url


def validate_config(value):
    if isinstance(value,dict):value={**DEFAULTS,**value}
    if not isinstance(value, dict) or set(value) != set(DEFAULTS):
        raise ValueError('Invalid collaboration settings')
    if type(value['enabled']) is not bool or type(value['port']) is not int or not 1024 <= value['port'] <= 65535:
        raise ValueError('Invalid collaboration port')
    url = validate_url(value['publicUrl'])
    if type(value['anonymousEnabled']) is not bool:
        raise ValueError('Invalid anonymous access setting')
    rules = value['aiRules']
    if not isinstance(rules, str) or len(rules.encode('utf-8')) > MAX_AI_RULES or '\x00' in rules:
        raise ValueError('Invalid AI rules (maximum 32768 UTF-8 bytes)')
    return {**value, 'publicUrl': url, 'adminName': username(value['adminName'])}


def config():
    path = config_path()
    if not path.is_file():return dict(DEFAULTS)
    value=json.loads(path.read_text(encoding='utf-8'))
    # A formerly shared single document must not silently expose the full catalog.
    value.pop('guestDocument',None)
    return validate_config(value)


def save_config(value):
    value = validate_config(value)
    write_json(config_path(), value)
    return value


def ai_rules():
    return {'rules': config()['aiRules']}


def observed_url():
    path=user_dir()/'collaboration-address.json'
    try:return validate_url(json.loads(path.read_text(encoding='utf-8'))['url'])
    except (OSError,ValueError,KeyError,TypeError):return ''


def share_url():
    return config()['publicUrl'] or observed_url()


def observe_url(value):
    value=validate_url(value)
    if not value:return
    with LOCK:
        if value != observed_url():
            write_json(user_dir()/'collaboration-address.json',{'url':value})


def identity():
    return ACTOR.get() or administrator()


def administrator():
    try:
        name = config()['adminName']
    except (OSError, ValueError, TypeError):
        name = DEFAULTS['adminName']
    return {'id': ADMIN_ID, 'name': name}


def git_identity(base, local=False):
    actor = administrator() if local else identity()
    email = actor['id'] + '@paperediter.local'
    return {**base, 'GIT_AUTHOR_NAME': actor['name'], 'GIT_COMMITTER_NAME': actor['name'],
            'GIT_AUTHOR_EMAIL': email, 'GIT_COMMITTER_EMAIL': email}


def stamp_annotations(old, new):
    """Server-owned attribution, separate from mergeable editor content."""
    # Preserve provenance across restores, even after public access is disabled.
    if old.get('remoteEdited') or (ACTOR.get() is not None and old != new):
        new['remoteEdited'] = True
    def notes(doc):
        return {**{n['id']: ('trash', n) for e in doc.get('trash', []) for n in e['nodes']},
                **{n['id']: ('active', n) for n in doc['blocks']}}
    before, after = notes(old), notes(new)
    authors = dict(old.get('annotationAuthors', {}))
    historical = new.get('annotationAuthors', {})
    actor = identity()
    actor = {'id': actor['id'], 'name': actor['name']}
    for ident in before.keys() | after.keys():
        if before.get(ident) == after.get(ident):
            continue
        prior = authors.get(ident) or historical.get(ident)
        created = prior['created'] if prior else administrator() if ident in before else actor
        authors[ident] = {'created': created, 'modified': actor}
    if authors:
        new['annotationAuthors'] = authors
    else:
        new.pop('annotationAuthors', None)


@contextlib.contextmanager
def as_actor(account):
    token = ACTOR.set(account)
    try:
        yield
    finally:
        ACTOR.reset(token)


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt), ITERATIONS).hex()


def password_record(password):
    if not isinstance(password, str) or not 8 <= len(password) <= 256:
        raise ValueError('Password must contain 8–256 characters')
    salt = secrets.token_hex(16)
    return salt, password_hash(password, salt)


def token_hash(token):
    return hashlib.sha256(token.encode('ascii')).hexdigest()


class Accounts:
    def __init__(self, root=None):
        self.root = root or user_dir()
        self.path = self.root / 'accounts.sqlite3'

    def credential_key(self, create=False):
        path=self.root/'credentials.key'
        try:key=path.read_bytes()
        except FileNotFoundError:
            if not create:return None
            try:
                with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as stream:
                    key=AESGCM.generate_key(bit_length=256)
                    stream.write(key);stream.flush();os.fsync(stream.fileno())
            except FileExistsError:key=path.read_bytes()
        if len(key)!=32:raise ValueError('Invalid local credential key')
        return key

    def remember_password(self, db, ident, password):
        nonce=secrets.token_bytes(12)
        encrypted=nonce+AESGCM(self.credential_key(create=True)).encrypt(nonce,password.encode('utf-8'),ident.encode('ascii'))
        db.execute('INSERT INTO credentials(account,ciphertext) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET ciphertext=excluded.ciphertext',(ident,encrypted))

    def recover_password(self, ident, encrypted):
        if encrypted is None:return None
        try:
            key=self.credential_key()
            if key is None:return None
            return AESGCM(key).decrypt(encrypted[:12],encrypted[12:],ident.encode('ascii')).decode('utf-8')
        except (OSError,ValueError,InvalidTag):return None

    @contextlib.contextmanager
    def db(self):
        self.root.mkdir(parents=True, exist_ok=True)
        with LOCK:
            db = sqlite3.connect(self.path, timeout=15)
            db.row_factory = sqlite3.Row
            try:
                db.executescript('''CREATE TABLE IF NOT EXISTS accounts (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized TEXT NOT NULL UNIQUE,
                    salt TEXT NOT NULL, password TEXT NOT NULL, enabled INTEGER NOT NULL,
                    key_nonce TEXT NOT NULL, preferences TEXT NOT NULL DEFAULT '{}');
                    CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY, account TEXT NOT NULL, expires REAL NOT NULL);
                    CREATE TABLE IF NOT EXISTS credentials (account TEXT PRIMARY KEY, ciphertext BLOB NOT NULL);
                    CREATE TABLE IF NOT EXISTS guest_preferences (id TEXT PRIMARY KEY, preferences TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS attempts (name TEXT PRIMARY KEY, count INTEGER NOT NULL, until REAL NOT NULL);''')
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise
            finally:
                db.close()

    @staticmethod
    def summary(row):
        return {'id': row['id'], 'name': row['name'], 'enabled': bool(row['enabled'])}

    def listing(self):
        with self.db() as db:
            return [self.summary(r) for r in db.execute('SELECT * FROM accounts ORDER BY normalized')]

    def credentials(self, ident=None):
        """Explicit management-only credential access; never include in normal listings."""
        with self.db() as db:
            query='SELECT a.*, c.ciphertext FROM accounts a LEFT JOIN credentials c ON a.id=c.account'
            rows=db.execute(query+' WHERE a.id=?' if ident else query+' ORDER BY a.normalized',(ident,) if ident else ())
            return [{**self.summary(r),'password':self.recover_password(r['id'],r['ciphertext'])} for r in rows]

    def create(self, name, password):
        name = username(name)
        if name.casefold() == config()['adminName'].casefold() or name.casefold() == ADMIN_ID:
            raise ValueError('Reserved administrator name')
        salt, hashed = password_record(password)
        ident = uuid.uuid4().hex
        with self.db() as db:
            try:
                db.execute('INSERT INTO accounts(id,name,normalized,salt,password,enabled,key_nonce) VALUES(?,?,?,?,?,1,?)',
                           (ident, name, name.casefold(), salt, hashed, secrets.token_hex(32)))
                self.remember_password(db,ident,password)
            except sqlite3.IntegrityError as exc:
                raise ValueError('Username already exists') from exc
        return ident

    def update(self, ident, *, name=None, password=None, enabled=None):
        with self.db() as db:
            row = db.execute('SELECT * FROM accounts WHERE id=?', (ident,)).fetchone()
            if not row:
                raise ValueError('Unknown account')
            if name is not None:
                name = username(name)
                if name.casefold() in (config()['adminName'].casefold(), ADMIN_ID):
                    raise ValueError('Reserved administrator name')
                try:
                    db.execute('UPDATE accounts SET name=?,normalized=? WHERE id=?', (name, name.casefold(), ident))
                except sqlite3.IntegrityError as exc:
                    raise ValueError('Username already exists') from exc
            if password is not None:
                salt, hashed = password_record(password)
                if not hmac.compare_digest(password_hash(password,row['salt']),row['password']):
                    db.execute('UPDATE accounts SET salt=?,password=? WHERE id=?', (salt, hashed, ident))
                    db.execute('DELETE FROM sessions WHERE account=?', (ident,))
                self.remember_password(db,ident,password)
            if enabled is not None:
                if type(enabled) is not bool:
                    raise ValueError('Invalid account status')
                db.execute('UPDATE accounts SET enabled=? WHERE id=?', (int(enabled), ident))
                if not enabled:
                    db.execute('DELETE FROM sessions WHERE account=?', (ident,))
                    db.execute('UPDATE accounts SET key_nonce=? WHERE id=?', (secrets.token_hex(32), ident))

    def login(self, name, password):
        if not isinstance(password, str) or len(password) > 256:
            return None
        try:
            name = username(name).casefold()
        except ValueError:
            return None
        now = time.time()
        with self.db() as db:
            db.execute('DELETE FROM attempts WHERE until<=?', (now,))
            # Per-account and global throttles; a reverse proxy can share one IP.
            for key, limit in ((name, 8), ('*all*', 80)):
                attempt = db.execute('SELECT * FROM attempts WHERE name=?', (key,)).fetchone()
                if attempt and attempt['count'] >= limit:
                    return None
            row = db.execute('SELECT * FROM accounts WHERE normalized=?', (name,)).fetchone()
            hashed = password_hash(password, row['salt'] if row else '00' * 16)
            if not row or not hmac.compare_digest(hashed, row['password']) or not row['enabled']:
                for key in (name, '*all*'):
                    db.execute('INSERT INTO attempts VALUES(?,1,?) ON CONFLICT(name) DO UPDATE SET count=count+1', (key, now + 60))
                return None
            saved=db.execute('SELECT ciphertext FROM credentials WHERE account=?',(row['id'],)).fetchone()
            if not saved or self.recover_password(row['id'],saved[0])!=password:
                # A successful login can recover an existing hash-only account
                # without resetting its password or changing its sessions.
                try:self.remember_password(db,row['id'],password)
                except (OSError,ValueError):pass
            db.execute('DELETE FROM attempts WHERE name=?', (name,))
            db.execute('DELETE FROM sessions WHERE expires<=?', (now,))
            token = secrets.token_urlsafe(32)
            db.execute('INSERT INTO sessions VALUES(?,?,?)', (token_hash(token), row['id'], now + SESSION_SECONDS))
            return token

    def session(self, token):
        if not isinstance(token, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
            return None
        with self.db() as db:
            row = db.execute('SELECT a.* FROM accounts a JOIN sessions s ON a.id=s.account WHERE s.token=? AND s.expires>? AND a.enabled=1', (token_hash(token), time.time())).fetchone()
            return self.summary(row) if row else None

    def logout(self, token):
        if isinstance(token, str) and re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
            with self.db() as db:
                db.execute('DELETE FROM sessions WHERE token=?', (token_hash(token),))

    def guest(self,token=None,create=False):
        with self.db() as db:
            db.execute("INSERT OR IGNORE INTO secrets VALUES('guest',?)",(secrets.token_hex(32),))
            secret=bytes.fromhex(db.execute("SELECT value FROM secrets WHERE name='guest'").fetchone()[0])
            def signature(ident):return hmac.new(secret,ident.encode('ascii'),hashlib.sha256).hexdigest()
            match=re.fullmatch(r'g_([a-f0-9]{32})_([a-f0-9]{64})',token or '')
            if match and hmac.compare_digest(signature(match[1]),match[2]):ident=match[1]
            elif create:
                ident=uuid.uuid4().hex;token='g_'+ident+'_'+signature(ident)
            else:return None,None
            return {'id':'guest_'+ident,'name':'匿名访客 '+ident[:6],'guest':True},token

    @staticmethod
    def _key(db, row):
        db.execute("INSERT OR IGNORE INTO secrets VALUES('mcp',?)", (secrets.token_hex(32),))
        secret = db.execute("SELECT value FROM secrets WHERE name='mcp'").fetchone()[0]
        signature = hmac.new(bytes.fromhex(secret), (row['id'] + row['key_nonce']).encode('ascii'), hashlib.sha256).hexdigest()
        return 'pe_' + row['id'] + '_' + signature

    def key(self, ident, rotate=False):
        with self.db() as db:
            if rotate:
                db.execute('UPDATE accounts SET key_nonce=? WHERE id=? AND enabled=1', (secrets.token_hex(32), ident))
            row = db.execute('SELECT * FROM accounts WHERE id=? AND enabled=1', (ident,)).fetchone()
            if not row:
                raise ValueError('Account is disabled')
            return self._key(db, row)

    def bearer(self, key):
        if not isinstance(key, str) or not re.fullmatch(r'pe_[a-f0-9]{32}_[a-f0-9]{64}', key):
            return None
        with self.db() as db:
            row = db.execute('SELECT * FROM accounts WHERE id=? AND enabled=1', (key.split('_')[1],)).fetchone()
            if row and hmac.compare_digest(self._key(db, row), key):
                return self.summary(row)
            return None

    def preferences(self, ident):
        with self.db() as db:
            table='guest_preferences' if ident.startswith('guest_') else 'accounts'
            row = db.execute(f'SELECT preferences FROM {table} WHERE id=?', (ident,)).fetchone()
            return json.loads(row[0]) if row else {}

    def save_preferences(self, ident, values):
        with self.db() as db:
            encoded=json.dumps(values,ensure_ascii=False)
            if ident.startswith('guest_'):
                db.execute('INSERT INTO guest_preferences(id,preferences) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET preferences=excluded.preferences',(ident,encoded))
            else:db.execute('UPDATE accounts SET preferences=? WHERE id=?', (encoded, ident))
