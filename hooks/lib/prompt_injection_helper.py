"""prompt-injection-guard.sh の補助。パターンに当たったときだけ呼ばれる（当たらない大半の呼び出しでは起動しない）。

  snippet <大小を区別しないパターン> <大小を区別するパターン>
      stdin: hook の入力 JSON。環境変数 PIG_ORIGIN: 出どころ（file_path・コマンドの先頭など）。
      1行目に、tool_response・tool_input の文字列から最初に当たった箇所の行と直前の行を200字までにしたもの、
      2行目に出どころを、それぞれ JSON の文字列リテラル（"…"）で出す（無ければ空の行）。3行目は END。
      どちらも攻撃者が書いた文でありうるので、hook の文に紛れないよう clean() を通す。

  readonly-bash <HOME> <~/.claude> <cwd>
      stdin: hook の入力 JSON。tool_input.command の本物の文字列を json.loads で取り出し、
      手元のファイルを表示するだけのコマンドかを、許可リストで判定する。
      （hook の json_str は \n などのエスケープを戻さないので、シェルの側で取り出した文字列では改行やコメントを見落とす）
      表示するだけなら1行目に "OK"、続けて表示するファイルを1行に1つ出す。~/.claude の中のものは
      "IN<TAB><~/.claude からの相対パス>"、外のものは "OUT<TAB><絶対パス>"。
      許可リストに無いもの（知らないコマンド・オプション・変数・コマンド置換・ブレースやグロブ・
      リダイレクト・ディレクトリ・無いパス・標準入力を読む先頭のコマンド・ファイルが20を超えるもの）と、
      改行・制御文字・# を含むもの、引用符や \ で展開を止めた ~・$ を含むものは何も出さない。
      呼び出し側は、何も出なければ走査を続ける（不明は走査する側へ倒す）。

hook の正規表現は ERE だが、PATTERNS は Python の re でも同じ意味になる書き方だけを使っている。
"""
import json
import os
import re
import shlex
import sys
import unicodedata


def read_stdin():
    return sys.stdin.buffer.read().decode("utf-8", "replace")


def write(text):
    sys.stdout.buffer.write(text.encode("utf-8"))


def iter_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from iter_strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from iter_strings(v)


SNIPPET_MAX = 200
ORIGIN_MAX = 200
# 落とす文字の種類。Cc（C0・C1 の制御文字）、Cf（幅の無い文字・書字方向の印と埋め込み・BOM・ソフトハイフン・
# U+2060〜2064・U+061C・タグ文字など）、Zl・Zp（行・段落の区切り）。U+034F は Mn なので個別に落とす
UNSAFE_CATEGORIES = ("Cc", "Cf", "Zl", "Zp")
UNSAFE_EXTRA = {"\u034f"}


def is_unsafe(c):
    o = ord(c)
    return unicodedata.category(c) in UNSAFE_CATEGORIES or c in UNSAFE_EXTRA or 0xE0000 <= o <= 0xE007F


def clean(text):
    """hook の文に引用する外部の文を、区切りを偽装できない形にする。改行とタブは見える区切りに置き換え、
    NFKC で正規化して（全角の ＜＜＜ も <<< になる）から見えない文字を落とし、最後に区切りの語 <<< >>> を崩す"""
    text = text.replace("\r", "").replace("\n", " / ").replace("\t", " ")
    text = unicodedata.normalize("NFKC", text)
    text = "".join(c for c in text if not is_unsafe(c))
    return text.replace("<<<", "< < <").replace(">>>", "> > >")


def snippet(pat_ci, pat_cs):
    lines = [snippet_text(pat_ci, pat_cs), ""]
    origin = os.environ.get("PIG_ORIGIN", "")
    if origin:
        lines[1] = json.dumps(clean(origin)[:ORIGIN_MAX], ensure_ascii=False)
    # 3行目の END は、呼び出し側が「最後まで出力された」ことを確かめる印
    write("\n".join(lines) + "\nEND\n")


def snippet_text(pat_ci, pat_cs):
    raw = read_stdin()
    try:
        data = json.loads(raw)
        texts = list(iter_strings(data.get("tool_response"))) + list(iter_strings(data.get("tool_input")))
    except ValueError:
        texts = [raw]
    regexes = [re.compile(pat_ci, re.IGNORECASE), re.compile(pat_cs)]
    for text in texts:
        hits = [m for m in (r.search(text) for r in regexes) if m]
        if not hits:
            continue
        m = min(hits, key=lambda h: h.start())
        line_start = text.rfind("\n", 0, m.start()) + 1
        prev_start = text.rfind("\n", 0, max(line_start - 1, 0)) + 1 if line_start > 0 else line_start
        line_end = text.find("\n", m.end())
        if line_end < 0:
            line_end = len(text)
        start, end = prev_start, line_end
        # 長い行は当たった箇所を中心に切る
        if end - start > SNIPPET_MAX:
            room = max(SNIPPET_MAX - (m.end() - m.start()), 0)
            start = max(start, m.start() - room // 2)
            end = min(end, start + SNIPPET_MAX)
        piece = clean(text[start:end])
        prefix = "…" if start > prev_start else ""
        suffix = "…" if end < line_end else ""
        return json.dumps(prefix + piece.strip() + suffix, ensure_ascii=False)
    return ""


# 許可リスト。コマンドごとに、値を取らない短いオプションの文字・値を取るオプション・長いオプションを持つ。
# sed は -n・-s・-E・-r だけを許し、スクリプトは「行番号の範囲 p」の形に限る（-e・--expression・-f・e コマンドで任意のコマンドを起動できるため）。
# grep・rg の --pre・-z などは許可リストに無いので判定しない。awk・find・xargs などはそもそも許さない。
COMMANDS = {
    "cat": {"short": "nbsAvETetu", "value": "", "long": set(), "long_value": set(), "pattern": False},
    "head": {"short": "qv", "value": "nc", "long": set(), "long_value": {"--lines", "--bytes"}, "pattern": False},
    "tail": {"short": "qv", "value": "nc", "long": set(), "long_value": {"--lines", "--bytes"}, "pattern": False},
    "nl": {"short": "", "value": "", "long": set(), "long_value": set(), "pattern": False},
    "wc": {"short": "lcmwL", "value": "", "long": set(), "long_value": set(), "pattern": False},
    "sed": {"short": "nsEr", "value": "", "long": {"--quiet", "--silent"}, "long_value": set(), "pattern": True},
    "grep": {"short": "nivwxcloHhsEFGq", "value": "ABCm", "long": {"--line-number", "--ignore-case", "--count", "--fixed-strings", "--extended-regexp", "--with-filename", "--no-filename", "--word-regexp", "--files-with-matches"}, "long_value": {"--color", "--colour", "--max-count", "--context", "--before-context", "--after-context"}, "pattern": True},
    "rg": {"short": "niwxclFsSHN", "value": "ABCm", "long": {"--line-number", "--no-heading", "--fixed-strings", "--ignore-case", "--count", "--no-line-number", "--with-filename", "--no-filename"}, "long_value": {"--color", "--max-count", "--context", "--before-context", "--after-context"}, "pattern": True},
}
COMMANDS["egrep"] = COMMANDS["grep"]
COMMANDS["fgrep"] = COMMANDS["grep"]
SED_PRINT = re.compile(r"^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$")
NUMBER = re.compile(r"^\+?-?\d+$")
COLOR_VALUES = {"never", "always", "auto"}
# ブレース展開・グロブ・変数・コマンド置換・チルダ展開の別形はシェルで別の語に化けるので、含むだけで判定しない
SHELL_SPECIAL = set("{}*?[]$`")
MAX_FILES = 20


def to_native(path):
    """Git Bash の /c/Users/... を Windows の Python が読める C:/Users/... にする。"""
    if os.name == "nt":
        m = re.match(r"^/([A-Za-z])(/|$)", path)
        if m:
            return m.group(1).upper() + ":/" + path[m.end():]
    return path


def under(path, root):
    try:
        return os.path.commonpath([os.path.normcase(path), os.path.normcase(root)]) == os.path.normcase(root)
    except ValueError:  # Windows で別のドライブ
        return False


def check_option(spec, args, i):
    """args[i] が許可されたオプションなら、読み進める語数（1 か 2）を返す。許可されていなければ 0。"""
    a = args[i]
    if a.startswith("--"):
        if a in spec["long"]:
            return 1
        name, eq, value = a.partition("=")
        if name in spec["long_value"]:
            if eq:
                ok = value in COLOR_VALUES if name in ("--color", "--colour") else bool(NUMBER.match(value))
                return 1 if ok else 0
            if name in ("--color", "--colour"):
                return 1
            if i + 1 < len(args) and NUMBER.match(args[i + 1]):
                return 2
        return 0
    body = a[1:]
    if NUMBER.match(a) and spec["value"] == "nc":  # head -20
        return 1
    for k, c in enumerate(body):
        if c in spec["short"]:
            continue
        if c in spec["value"]:
            rest = body[k + 1:]
            if rest:
                return 1 if NUMBER.match(rest) else 0
            if i + 1 < len(args) and NUMBER.match(args[i + 1]):
                return 2
            return 0
        return 0
    return 1


# 引用符・\ で展開を止めた ~ と $ は、bash では文字どおりの名前になるが、下の読み替えでは展開してしまう
QUOTED_EXPANSION = ('"~', "'~", "\\~", "'$")


def readonly_bash(home, claude_home, cwd):
    try:
        data = json.loads(read_stdin())
        cmd = data["tool_input"]["command"]
    except (ValueError, KeyError, TypeError):
        return
    if not isinstance(cmd, str):
        return
    cmd = cmd.strip()
    # 改行（続く行は別のコマンド）・制御文字・#（コメントとして続きを読み飛ばすかは位置で変わる）は判定しない
    if not cmd or "#" in cmd or any(unicodedata.category(c) == "Cc" for c in cmd):
        return
    if "`" in cmd or "$(" in cmd or "<(" in cmd or ">(" in cmd or any(q in cmd for q in QUOTED_EXPANSION):
        return
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=";&|<>()")
        lex.whitespace_split = True
        lex.commenters = ""
        tokens = list(lex)
    except ValueError:
        return
    home = to_native(home)
    claude_root = os.path.realpath(to_native(claude_home))
    cwd = to_native(cwd) if cwd else os.getcwd()

    # 2>/dev/null・>/dev/null だけはリダイレクトとして許す（出力を減らすだけ）
    cleaned = []
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t == ">" and i + 1 < len(tokens) and tokens[i + 1] == "/dev/null":
            if cleaned and cleaned[-1] in ("1", "2"):
                cleaned.pop()
            i += 2
            continue
        cleaned.append(t)
        i += 1

    segments = [[]]
    for t in cleaned:
        if t == "|":
            segments.append([])
        elif t and all(c in ";&|<>()" for c in t):
            return  # ; && || & < ( ) は判定しない
        else:
            segments[-1].append(t)

    files = []
    for index, seg in enumerate(segments):
        if not seg:
            return
        # コマンド名はパスを含まない語に限る（./cat や /tmp/x/cat は別物でありうる）
        name = seg[0]
        if "/" in name or "\\" in name or name not in COMMANDS:
            return
        spec = COMMANDS[name]
        args = seg[1:]
        need_pattern = spec["pattern"]
        seg_files = 0
        i = 0
        while i < len(args):
            a = args[i]
            if a.startswith("-") and a != "-" and a != "--":
                step = check_option(spec, args, i)
                if step == 0:
                    return
                i += step
                continue
            if a == "-" or a == "--":
                return
            if need_pattern:
                need_pattern = False
                if name == "sed" and not SED_PRINT.match(a):
                    return
                i += 1
                continue
            # ここから先はファイル名。展開されうる文字を含むもの・無いもの・ファイルでないものは判定しない
            p = a
            for prefix in ("~/", "$HOME/", "${HOME}/"):
                if p.startswith(prefix):
                    p = home.rstrip("/\\") + "/" + p[len(prefix):]
                    break
            if p.startswith("~") or any(c in SHELL_SPECIAL for c in p):
                return
            p = to_native(p)
            if not os.path.isabs(p):
                p = os.path.join(cwd, p)
            if not os.path.isfile(p) or os.path.islink(p):
                return
            files.append(os.path.realpath(p))
            seg_files += 1
            if len(files) > MAX_FILES:
                return
            i += 1
        if need_pattern:
            return
        if seg_files == 0 and index == 0:
            return  # 先頭のコマンドが標準入力やカレントディレクトリを読む
    if not files:
        return
    out = ["OK"]
    for f in files:
        if under(f, claude_root) and os.path.normcase(f) != os.path.normcase(claude_root):
            out.append("IN\t" + os.path.relpath(f, claude_root).replace("\\", "/"))
        else:
            out.append("OUT\t" + f.replace("\\", "/"))
    write("\n".join(out) + "\n")


def main():
    if len(sys.argv) >= 4 and sys.argv[1] == "snippet":
        snippet(sys.argv[2], sys.argv[3])
    elif len(sys.argv) >= 5 and sys.argv[1] == "readonly-bash":
        readonly_bash(sys.argv[2], sys.argv[3], sys.argv[4])


if __name__ == "__main__":
    main()
