import Foundation

// What a language needs to have its comments, strings, numbers, keywords, types and calls coloured. A table for each
// family stands in for the Mac's lexer, which is a Rust crate.
struct Grammar: Sendable {
    struct Quote: Sendable {
        let open: [UInt8]
        let close: [UInt8]
        var multiline = false
        var escapes = true

        init(_ open: String, _ close: String? = nil, multiline: Bool = false, escapes: Bool = true) {
            self.open = Array(open.utf8)
            self.close = Array((close ?? open).utf8)
            self.multiline = multiline
            self.escapes = escapes
        }
    }

    struct Block: Sendable {
        let open: [UInt8]
        let close: [UInt8]
        var nests = false

        init(_ open: String, _ close: String, nests: Bool = false) {
            self.open = Array(open.utf8)
            self.close = Array(close.utf8)
            self.nests = nests
        }
    }

    // What names a value rather than being one.
    enum Keys: Sendable {
        case none
        // A string before a colon.
        case json
        case yaml
        // A word before the first `=`, under a `[section]`.
        case toml
        // A property before a colon, but not a selector.
        case css
    }

    // What a `#` starts, where it starts no comment.
    enum Hash: Sendable {
        case none
        // C's `#include`, up to the end of the line.
        case line
        // Rust's `#[…]`.
        case bracket
        // Swift's `#if`, and its raw strings.
        case word
        case color
    }

    var lineComments: [[UInt8]] = []
    // A `#` in the middle of a word starts no comment.
    var commentsAfterSpace = false
    var block: Block?
    // The longest first, so `"""` is not read as an empty string and a quote.
    var quotes: [Quote] = []
    var keywords: Set<String> = []
    var types: Set<String> = []
    var anyCase = false
    var capitalTypes = true
    var calls = true
    // `@name` marks an attribute, or a variable as in Ruby.
    var at: SyntaxRole? = .attribute
    var dollarVariables = false
    var hash = Hash.none
    var keys = Keys.none
    // Rust's `'a` is a lifetime, and only `'a'` a character.
    var lifetimes = false
    // The letters that may stand right before a quote, as in Python's `f"…"`.
    var prefixes: Set<String> = []
    var markup = false

    // Words after these name a function, also with no parenthesis next to the name.
    static let declaring: Set<String> = ["func", "fn", "def", "function", "fun"]

    static func named(_ name: String) -> Grammar? { table[name] }

    private static func words(_ text: String) -> Set<String> { Set(text.split(separator: " ").map(String.init)) }

    private static func cLike(_ keywords: String, types: String = "", quotes: [Quote] = [Quote("\""), Quote("'")], hash: Hash = .none) -> Grammar {
        Grammar(lineComments: [Array("//".utf8)], block: Block("/*", "*/"), quotes: quotes, keywords: words(keywords), types: words(types), hash: hash)
    }

    private static func hashed(_ keywords: String, types: String = "", quotes: [Quote] = [Quote("\""), Quote("'")]) -> Grammar {
        Grammar(lineComments: [Array("#".utf8)], commentsAfterSpace: true, quotes: quotes, keywords: words(keywords), types: words(types))
    }

    private static let swift: Grammar = {
        var it = cLike(
            """
            actor any as associatedtype async await borrowing break case catch class consuming continue convenience default defer deinit didSet do dynamic else enum extension fallthrough false \
            fileprivate final for func get guard if import in indirect infix init inout internal is isolated lazy let macro mutating nil nonisolated nonmutating open operator override package \
            postfix precedencegroup prefix private protocol public repeat required rethrows return self Self sending set some static struct subscript super switch throw throws true try typealias \
            unowned var weak where while willSet yield
            """, quotes: [Quote("\"\"\"", multiline: true), Quote("\"")], hash: .word
        )
        it.block = Block("/*", "*/", nests: true)
        return it
    }()

    private static let script = cLike(
        """
        abstract as async await break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements \
        import in infer instanceof interface is keyof let module namespace new null of override private protected public readonly return satisfies set static super switch this throw true try \
        type typeof undefined var void while with yield
        """, types: "any bigint boolean never number object string symbol unknown", quotes: [Quote("`", multiline: true), Quote("\""), Quote("'")]
    )

    private static let rust: Grammar = {
        var it = cLike(
            """
            as async await break const continue crate dyn else enum extern false fn for if impl in let loop macro_rules match mod move mut pub ref return self Self static struct super trait true \
            type union unsafe use where while
            """, types: "bool char f32 f64 i128 i16 i32 i64 i8 isize str u128 u16 u32 u64 u8 usize", quotes: [Quote("\"", multiline: true)], hash: .bracket
        )
        it.block = Block("/*", "*/", nests: true)
        it.lifetimes = true
        it.prefixes = ["b", "c", "r", "br", "cr"]
        return it
    }()

    private static let go: Grammar = {
        var it = cLike(
            """
            break case chan const continue default defer else fallthrough false for func go goto if import interface iota map nil package range return select struct switch true type var
            """, types: "any bool byte comparable complex128 complex64 error float32 float64 int int16 int32 int64 int8 rune string uint uint16 uint32 uint64 uint8 uintptr",
            quotes: [Quote("`", multiline: true, escapes: false), Quote("\""), Quote("'")]
        )
        // An exported function starts with a capital too.
        it.capitalTypes = false
        return it
    }()

    private static let c = cLike(
        """
        alignas alignof auto break case catch class concept const constexpr consteval constinit continue co_await co_return co_yield default delete do else enum explicit export extern false final \
        for friend goto if import inline module mutable namespace new noexcept nullptr NULL operator override private protected public register requires restrict return sizeof static static_assert \
        static_cast struct switch template this throw true try typedef typename union using virtual volatile while
        """, types: "bool char char8_t double float int int16_t int32_t int64_t int8_t long short signed size_t ssize_t uint16_t uint32_t uint64_t uint8_t unsigned void wchar_t", hash: .line
    )

    private static let java = cLike(
        """
        abstract assert break case catch class const continue default do else enum exports extends false final finally for goto if implements import instanceof interface module native new null \
        package permits private protected public record requires return sealed static strictfp super switch synchronized this throw throws transient true try var volatile while yield
        """, types: "boolean byte char double float int long short void", quotes: [Quote("\"\"\"", multiline: true), Quote("\""), Quote("'")]
    )

    private static let kotlin = cLike(
        """
        abstract actual annotation as break by catch class companion const constructor continue crossinline data do else enum expect external false final finally for fun get if import in infix init \
        inline inner interface internal is it lateinit noinline null object open operator out override package private protected public reified return sealed set super suspend tailrec this throw true \
        try typealias val value var vararg when where while
        """, quotes: [Quote("\"\"\"", multiline: true, escapes: false), Quote("\""), Quote("'")]
    )

    private static let csharp = cLike(
        """
        abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern false finally fixed for foreach get if implicit in init interface \
        internal is lock namespace new null operator out override params partial private protected public readonly record ref required return sealed set sizeof stackalloc static struct switch this \
        throw true try typeof unchecked unsafe using var virtual volatile when where while with yield
        """, types: "bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort void",
        quotes: [Quote("\"\"\"", multiline: true, escapes: false), Quote("\""), Quote("'")], hash: .line
    )

    private static let dart = cLike(
        """
        abstract as assert async await base break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for \
        get if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show static super switch sync this throw true try typedef var void \
        when while with yield
        """, types: "bool double int num", quotes: [Quote("\"\"\"", multiline: true), Quote("'''", multiline: true), Quote("\""), Quote("'")]
    )

    private static let scala = cLike(
        """
        abstract case catch class def do else enum export extends extension false final finally for given if implicit import inline lazy match new null object opaque open override package private \
        protected return sealed super then this throw trait true try type using val var while with yield
        """, quotes: [Quote("\"\"\"", multiline: true, escapes: false), Quote("\""), Quote("'")]
    )

    private static let php: Grammar = {
        var it = cLike(
            """
            abstract and as break case catch class clone const continue declare default do echo else elseif empty enum extends false final finally fn for foreach function global goto if implements \
            include include_once instanceof insteadof interface isset match namespace new null or print private protected public readonly require require_once return static switch this throw trait \
            true try unset use var while xor yield
            """, types: "array bool callable float int iterable mixed never object string void", quotes: [Quote("\"", multiline: true), Quote("'", multiline: true)]
        )
        it.lineComments.append(Array("#".utf8))
        it.dollarVariables = true
        it.at = nil
        it.anyCase = true
        it.hash = .bracket
        return it
    }()

    private static let zig = cLike(
        """
        align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern false fn for if inline noalias nosuspend null \
        opaque or orelse packed pub resume return struct suspend switch test threadlocal true try undefined union unreachable usingnamespace var volatile while
        """, types: "anyerror bool comptime_float comptime_int f16 f32 f64 i16 i32 i64 i8 isize noreturn type u16 u32 u64 u8 usize void"
    )

    private static let python: Grammar = {
        var it = hashed(
            """
            False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self \
            try while with yield
            """, types: "bool bytes dict float frozenset int list object set str tuple",
            quotes: [Quote("\"\"\"", multiline: true), Quote("'''", multiline: true), Quote("\""), Quote("'")]
        )
        it.commentsAfterSpace = false
        it.prefixes = ["b", "f", "r", "u", "br", "fr", "rb", "rf", "B", "F", "R", "U"]
        return it
    }()

    private static let ruby: Grammar = {
        var it = hashed(
            """
            BEGIN END alias and attr_accessor attr_reader attr_writer begin break case class def defined? do else elsif end ensure extend false for if in include module next nil not or private \
            protected public raise redo require require_relative rescue retry return self super then true undef unless until when while yield
            """
        )
        it.at = .property
        it.dollarVariables = true
        return it
    }()

    private static let elixir = hashed(
        "after alias and case catch cond def defimpl defmacro defmodule defp defprotocol defstruct do else end false fn for if import in nil not or quote raise receive require rescue true try unless unquote use when with",
        quotes: [Quote("\"\"\"", multiline: true), Quote("\"")]
    )

    private static let shell: Grammar = {
        var it = hashed("break case continue declare do done elif else esac exit export fi for function if in local readonly return select set shift source then trap unset until while")
        it.capitalTypes = false
        it.calls = false
        it.at = nil
        it.dollarVariables = true
        return it
    }()

    private static let docker: Grammar = {
        var it = shell
        it.keywords = words("ADD ARG AS CMD COPY ENTRYPOINT ENV EXPOSE FROM HEALTHCHECK LABEL ONBUILD RUN SHELL STOPSIGNAL USER VOLUME WORKDIR")
        return it
    }()

    private static let make: Grammar = {
        var it = shell
        it.keywords = words("define else endef endif export ifdef ifeq ifndef ifneq include override unexport vpath")
        return it
    }()

    private static let json: Grammar = {
        var it = cLike("true false null", quotes: [Quote("\"")])
        it.capitalTypes = false
        it.calls = false
        it.at = nil
        it.keys = .json
        return it
    }()

    private static let yaml: Grammar = {
        var it = hashed("true false null yes no on off")
        it.keys = .yaml
        return it
    }()

    private static let toml: Grammar = {
        var it = hashed("true false", quotes: [Quote("\"\"\"", multiline: true), Quote("'''", multiline: true, escapes: false), Quote("\""), Quote("'", escapes: false)])
        it.capitalTypes = false
        it.calls = false
        it.at = nil
        it.keys = .toml
        return it
    }()

    private static let css: Grammar = {
        var it = cLike("", hash: .color)
        it.lineComments = []
        it.capitalTypes = false
        it.keys = .css
        return it
    }()

    private static let scss: Grammar = {
        var it = css
        it.lineComments = [Array("//".utf8)]
        it.dollarVariables = true
        return it
    }()

    private static let sql: Grammar = {
        var it = Grammar(lineComments: [Array("--".utf8)], block: Block("/*", "*/"), quotes: [Quote("'", multiline: true, escapes: false), Quote("\"", escapes: false)])
        it.keywords = words(
            """
            add all alter and any as asc begin between by cascade case check column commit constraint create cross database default delete desc distinct drop else end exists explain false foreign from \
            full function group having if in index inner insert into is join key lateral left like limit not null offset on or order outer over partition primary references returning right rollback row \
            select set table then transaction trigger true truncate union unique update using values view when where with
            """
        )
        it.types = words("bigint boolean bytea char date decimal double float int integer json jsonb numeric real serial smallint text time timestamp timestamptz uuid varchar")
        it.anyCase = true
        it.capitalTypes = false
        it.at = nil
        return it
    }()

    private static let lua: Grammar = {
        var it = Grammar(lineComments: [Array("--".utf8)], block: Block("--[[", "]]"), quotes: [Quote("[[", "]]", multiline: true, escapes: false), Quote("\""), Quote("'")])
        it.keywords = words("and break do else elseif end false for function goto if in local nil not or repeat return self then true until while")
        it.at = nil
        return it
    }()

    private static let html = Grammar(block: Block("<!--", "-->"), quotes: [Quote("\"", multiline: true, escapes: false), Quote("'", multiline: true, escapes: false)], markup: true)

    // By the name after a fence, and by a file's extension or its whole name, in lower case.
    private static let table: [String: Grammar] = {
        let named: [(String, Grammar)] = [
            ("swift", swift),
            ("js jsx mjs cjs javascript node ts tsx mts cts typescript", script),
            ("rs rust", rust),
            ("go golang", go),
            ("c h cc cpp cxx hh hpp c++ m mm objc objective-c metal glsl hlsl", c),
            ("java groovy gradle", java),
            ("kt kts kotlin", kotlin),
            ("cs csharp c#", csharp),
            ("dart", dart),
            ("scala sc", scala),
            ("php", php),
            ("zig", zig),
            ("py pyi python python3", python),
            ("rb ruby rake gemspec ru gemfile rakefile podfile brewfile fastfile", ruby),
            ("ex exs elixir", elixir),
            ("sh bash zsh fish shell console shellscript bashrc zshrc zprofile bash_profile profile env", shell),
            ("dockerfile docker containerfile", docker),
            ("make makefile mk", make),
            ("json jsonc json5 webmanifest", json),
            ("yaml yml", yaml),
            ("toml ini cfg conf editorconfig gitconfig properties", toml),
            ("css", css),
            ("scss sass less", scss),
            ("sql psql mysql sqlite postgresql", sql),
            ("lua", lua),
            ("html htm xml svg vue svelte astro plist xhtml erb", html),
        ]
        return Dictionary(uniqueKeysWithValues: named.flatMap { names, grammar in names.split(separator: " ").map { (String($0), grammar) } })
    }()
}
