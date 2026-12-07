"""Servidor do painel Atendimento Geus, com login.

Uso (na pasta do painel):
    python3 servir.py --criar-usuario admin       -> define/troca a senha (pede na tela)
    python3 servir.py                             -> http://127.0.0.1:8000
    python3 servir.py --endereco 0.0.0.0 --porta 8000

Serve SOMENTE os arquivos do painel e os CSV de dados, e só depois do login.
Nada além disso fica acessível (nem .git, nem coleta.py, nem estado/log).
Não usa nem recebe a chave da API.

A senha fica guardada como hash PBKDF2-SHA256 (com sal) em
~/.config/geus/painel_usuarios.json (permissão 600), fora da pasta do painel.
Outro caminho: variável GEUS_USUARIOS.
"""
import argparse
import base64
import getpass
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

PASTA = Path(__file__).resolve().parent
ARQ_USUARIOS = Path(os.environ.get("GEUS_USUARIOS", Path.home() / ".config" / "geus" / "painel_usuarios.json"))

ARQUIVOS_FIXOS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/dashboard.css": ("dashboard.css", "text/css; charset=utf-8"),
    "/dashboard.js": ("dashboard.js", "text/javascript; charset=utf-8"),
    "/atendentes.csv": ("atendentes.csv", "text/csv; charset=utf-8"),
    "/ultima_atualizacao.csv": ("ultima_atualizacao.csv", "text/csv; charset=utf-8"),
    "/meses.csv": ("meses.csv", "text/csv; charset=utf-8"),
}
CSV_DO_MES = re.compile(r"^/por_atendente_(horario_)?\d{4}-\d{2}\.csv$")
PUBLICOS = {"/login.css": ("login.css", "text/css; charset=utf-8")}

COOKIE = "geus_sessao"
SESSAO_OCIOSA_S = 12 * 3600          # sem nenhuma requisição por 12 h -> sai
SESSAO_MAXIMA_S = 7 * 24 * 3600      # no máximo 7 dias, mesmo em uso
TENTATIVAS_MAX = 5                   # erros seguidos por endereço...
BLOQUEIO_S = 15 * 60                 # ...bloqueiam o login por 15 min
ITERACOES = 600_000

CSP_LOGIN = ("default-src 'none'; style-src 'self'; form-action 'self'; "
             "base-uri 'none'; frame-ancestors 'none'")


# ---------- senha ----------

def gerar_hash(senha, iteracoes=ITERACOES):
    sal = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", senha.encode("utf-8"), sal, iteracoes)
    b64 = lambda b: base64.b64encode(b).decode("ascii")
    return f"pbkdf2_sha256${iteracoes}${b64(sal)}${b64(dk)}"


def conferir_hash(senha, guardado):
    try:
        algoritmo, iteracoes, sal, dk = guardado.split("$")
        if algoritmo != "pbkdf2_sha256":
            return False
        calc = hashlib.pbkdf2_hmac("sha256", senha.encode("utf-8"), base64.b64decode(sal), int(iteracoes))
        return hmac.compare_digest(calc, base64.b64decode(dk))
    except (ValueError, TypeError):
        return False


# Hash de uma senha aleatória: usado quando o usuário não existe, para o tempo de resposta ser o mesmo.
HASH_FALSO = gerar_hash(secrets.token_urlsafe(16))


def ler_usuarios():
    try:
        dados = json.loads(ARQ_USUARIOS.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except ValueError:
        sys.exit(f"{ARQ_USUARIOS} está corrompido. Recrie com: python3 servir.py --criar-usuario admin")
    return {u: h for u, h in dados.get("usuarios", {}).items() if isinstance(h, str)}


def criar_usuario(nome):
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,40}", nome):
        sys.exit("Nome de usuário inválido (use letras, números, ponto, hífen ou sublinhado).")
    senha = getpass.getpass(f"Senha para {nome}: ")
    if len(senha) < 8:
        sys.exit("A senha precisa ter pelo menos 8 caracteres.")
    if getpass.getpass("Repita a senha: ") != senha:
        sys.exit("As senhas não conferem. Nada foi alterado.")
    usuarios = ler_usuarios()
    usuarios[nome] = gerar_hash(senha)
    ARQ_USUARIOS.parent.mkdir(parents=True, exist_ok=True)
    tmp = ARQ_USUARIOS.with_name(ARQ_USUARIOS.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as arq:
        json.dump({"usuarios": usuarios}, arq, indent=2)
    os.replace(tmp, ARQ_USUARIOS)
    try:
        os.chmod(ARQ_USUARIOS, 0o600)
    except OSError:
        pass
    print(f"Usuário {nome} salvo em {ARQ_USUARIOS}. Reinicie o servidor do painel para valer.")


# ---------- sessões e bloqueio (em memória: reiniciar o servidor encerra as sessões) ----------

class Sessoes:
    def __init__(self):
        self.trava = threading.Lock()
        self.ativas = {}      # token -> {"usuario", "criada", "vista"}
        self.erros = {}       # ip -> [quantidade, bloqueado_ate, primeiro_erro]

    def criar(self, usuario):
        token = secrets.token_urlsafe(32)
        agora = time.time()
        with self.trava:
            self.ativas[token] = {"usuario": usuario, "criada": agora, "vista": agora}
        return token

    def validar(self, token):
        if not token:
            return None
        agora = time.time()
        with self.trava:
            s = self.ativas.get(token)
            if not s:
                return None
            if agora - s["vista"] > SESSAO_OCIOSA_S or agora - s["criada"] > SESSAO_MAXIMA_S:
                del self.ativas[token]
                return None
            s["vista"] = agora
            return s["usuario"]

    def encerrar(self, token):
        with self.trava:
            self.ativas.pop(token, None)

    def bloqueado(self, ip):
        with self.trava:
            e = self.erros.get(ip)
            return bool(e and e[1] > time.time())

    def registrar_erro(self, ip):
        agora = time.time()
        with self.trava:
            e = self.erros.get(ip)
            if not e or agora - e[2] > BLOQUEIO_S:
                e = [0, 0, agora]
            e[0] += 1
            if e[0] >= TENTATIVAS_MAX:
                e[1] = agora + BLOQUEIO_S
            self.erros[ip] = e

    def limpar_erros(self, ip):
        with self.trava:
            self.erros.pop(ip, None)


SESSOES = Sessoes()
USUARIOS = {}


def pagina_login(mensagem=""):
    corpo = (PASTA / "login.html").read_text(encoding="utf-8")
    aviso = f'<p class="erro" role="alert">{html.escape(mensagem)}</p>' if mensagem else ""
    return corpo.replace("<!--MENSAGEM-->", aviso).encode("utf-8")


class Painel(BaseHTTPRequestHandler):
    server_version = "PainelGeus"
    sys_version = ""

    # ----- utilitários -----
    def caminho(self):
        return unquote(urlsplit(self.path).path)

    def token(self):
        for parte in self.headers.get("Cookie", "").split(";"):
            nome, _, valor = parte.strip().partition("=")
            if nome == COOKIE:
                return valor
        return None

    def usuario(self):
        return SESSOES.validar(self.token())

    def ip(self):
        return self.client_address[0]

    def mesma_origem(self):
        """Bloqueia POST vindo de outro site (CSRF): Origin, se vier, precisa ser este servidor."""
        origem = self.headers.get("Origin")
        if not origem or origem == "null":
            return origem is None
        return urlsplit(origem).netloc == self.headers.get("Host", "")

    def responder(self, status, corpo, tipo, extras=None):
        self.send_response(status)
        self.send_header("Content-Type", tipo)
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        # same-origin (e não no-referrer): com no-referrer o navegador manda "Origin: null" no POST
        # do formulário e a checagem contra CSRF recusaria o próprio login.
        self.send_header("Referrer-Policy", "same-origin")
        for nome, valor in (extras or []):
            self.send_header(nome, valor)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(corpo)

    def redirecionar(self, destino, extras=None):
        self.responder(303, b"", "text/plain; charset=utf-8", [("Location", destino)] + (extras or []))

    def cookie(self, valor, max_age):
        return ("Set-Cookie", f"{COOKIE}={valor}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}")

    def texto(self, status, msg):
        self.responder(status, msg.encode("utf-8"), "text/plain; charset=utf-8")

    # ----- GET -----
    def do_GET(self):
        caminho = self.caminho()
        if caminho == "/login":
            if self.usuario():
                return self.redirecionar("/")
            return self.responder(200, pagina_login(), "text/html; charset=utf-8",
                                  [("Content-Security-Policy", CSP_LOGIN)])
        if caminho in PUBLICOS:
            nome, tipo = PUBLICOS[caminho]
            return self.enviar_arquivo(nome, tipo)
        if not self.usuario():
            if caminho in ("/", "/index.html"):
                return self.redirecionar("/login")
            return self.texto(401, "Sessao expirada. Entre de novo em /login")
        if caminho in ARQUIVOS_FIXOS:
            nome, tipo = ARQUIVOS_FIXOS[caminho]
        elif CSV_DO_MES.match(caminho):
            nome, tipo = caminho[1:], "text/csv; charset=utf-8"
        else:
            return self.texto(404, "Nao encontrado")
        self.enviar_arquivo(nome, tipo)

    do_HEAD = do_GET

    def enviar_arquivo(self, nome, tipo):
        try:
            conteudo = (PASTA / nome).read_bytes()
        except FileNotFoundError:
            return self.texto(404, "Arquivo nao encontrado")
        self.responder(200, conteudo, tipo)

    # ----- POST -----
    def do_POST(self):
        caminho = self.caminho()
        if not self.mesma_origem():
            return self.texto(403, "Origem nao permitida")
        if caminho == "/login":
            return self.entrar()
        if caminho == "/logout":
            token = self.token()
            if token:
                SESSOES.encerrar(token)
            return self.redirecionar("/login", [self.cookie("", 0)])
        self.texto(404, "Nao encontrado")

    def entrar(self):
        ip = self.ip()
        if SESSOES.bloqueado(ip):
            return self.responder(429, pagina_login("Muitas tentativas. Aguarde 15 minutos e tente de novo."),
                                  "text/html; charset=utf-8", [("Content-Security-Policy", CSP_LOGIN)])
        try:
            tamanho = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            tamanho = 0
        if tamanho <= 0 or tamanho > 4096:
            return self.texto(400, "Pedido invalido")
        campos = parse_qs(self.rfile.read(tamanho).decode("utf-8", "replace"))
        usuario = (campos.get("usuario") or [""])[0].strip()
        senha = (campos.get("senha") or [""])[0]
        guardado = USUARIOS.get(usuario)
        ok = conferir_hash(senha, guardado or HASH_FALSO) and guardado is not None
        if not ok:
            SESSOES.registrar_erro(ip)
            self.log_message("login recusado para %r", usuario[:40])
            return self.responder(401, pagina_login("Usuário ou senha incorretos."), "text/html; charset=utf-8",
                                  [("Content-Security-Policy", CSP_LOGIN)])
        SESSOES.limpar_erros(ip)
        self.log_message("login de %r", usuario)
        self.redirecionar("/", [self.cookie(SESSOES.criar(usuario), SESSAO_MAXIMA_S)])

    def log_message(self, formato, *args):
        sys.stderr.write("%s %s - %s\n" % (self.log_date_time_string(), self.ip(), formato % args))


def main():
    global USUARIOS
    p = argparse.ArgumentParser(description="Servidor do painel Atendimento Geus (com login)")
    p.add_argument("--porta", type=int, default=8000)
    p.add_argument("--endereco", default="127.0.0.1",
                   help="padrão 127.0.0.1 (só este computador); 0.0.0.0 libera para a rede")
    p.add_argument("--criar-usuario", metavar="NOME", help="define ou troca a senha de um usuário e sai")
    a = p.parse_args()
    if a.criar_usuario:
        return criar_usuario(a.criar_usuario)
    USUARIOS = ler_usuarios()
    if not USUARIOS:
        sys.exit(f"Nenhum usuário cadastrado em {ARQ_USUARIOS}.\n"
                 "Crie com: python3 servir.py --criar-usuario admin")
    try:
        servidor = ThreadingHTTPServer((a.endereco, a.porta), Painel)
    except OSError as erro:
        sys.exit(f"Não consegui abrir {a.endereco}:{a.porta} ({erro}). Tente outra porta: --porta 8080")
    print(f"Painel no ar: http://{a.endereco}:{a.porta}  (Ctrl+C para parar)", flush=True)
    try:
        servidor.serve_forever()
    except KeyboardInterrupt:
        print("\nPainel encerrado.")


if __name__ == "__main__":
    main()
