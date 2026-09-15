// Practical (not scholarly/ISO 9) Cyrillic->Latin transliteration, the same
// scheme that produces the spellings people actually type/search with (e.g.
// "Лазарев" -> "Lazarev") — deliberately not the irregular historical English
// spellings some names have (e.g. "Чайковский" -> "Chaykovskiy", not
// "Tchaikovsky"), since those aren't derivable from a table at all. One
// direction only (Cyrillic song data -> Latin search field): Latin -> Cyrillic
// is ambiguous (one Latin spelling can map to several Cyrillic ones) and out
// of scope, see docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md's
// sibling search feature notes.
const LOWER_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function cyrillicToLatin(text) {
  return String(text || '').replace(/[а-яёА-ЯЁ]/g, (char) => {
    const lower = char.toLowerCase();
    const mapped = LOWER_MAP[lower];
    if (mapped === undefined) return char;
    if (char !== lower && mapped) return mapped[0].toUpperCase() + mapped.slice(1);
    return mapped;
  });
}

module.exports = { cyrillicToLatin };
