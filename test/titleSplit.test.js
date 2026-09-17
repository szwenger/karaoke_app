const test = require('node:test');
const assert = require('node:assert/strict');
const { splitArtistTitle, splitArtistTitleOutsideBrackets, stripTrailingBracketedSuffix, stripBracketedSuffixesAnywhere } = require('../src/titleSplit');

test('splitArtistTitle splits on " - " and does not mistake a hyphen inside a name for the separator', () => {
  assert.deepEqual(splitArtistTitle('Queen - Bohemian Rhapsody'), { artist: 'Queen', title: 'Bohemian Rhapsody' });
  assert.deepEqual(splitArtistTitle('a-ha - Take On Me'), { artist: 'a-ha', title: 'Take On Me' });
  assert.equal(splitArtistTitle('no separator here'), null);
});

test('stripTrailingBracketedSuffix only strips a bracket group anchored at the very end, repeatedly if stacked', () => {
  assert.equal(stripTrailingBracketedSuffix('Black Widow (Karaoke Version)', ['karaoke']), 'Black Widow');
  assert.equal(stripTrailingBracketedSuffix('Some Song [Karaoke] (Remastered)', ['karaoke']), 'Some Song [Karaoke] (Remastered)');
  // Trailing plain text after the bracket blocks the anchor — this is the exact
  // gap stripBracketedSuffixesAnywhere below exists to cover.
  assert.equal(stripTrailingBracketedSuffix('Umbrella (Official Music Video) ft. JAY-Z', ['official music video']), 'Umbrella (Official Music Video) ft. JAY-Z');
});

test('stripBracketedSuffixesAnywhere strips every matching bracket group regardless of what follows it', () => {
  // The real case this was added for: a real YouTube search result whose
  // noise bracket wasn't the last thing in the string.
  assert.equal(
    stripBracketedSuffixesAnywhere('Umbrella (Orange Version) (Official Music Video) ft. JAŸ-Z', ['official music video']),
    'Umbrella (Orange Version) ft. JAŸ-Z',
  );
  assert.equal(stripBracketedSuffixesAnywhere('Malcolm Todd (Official Audio)', ['official audio']), 'Malcolm Todd');
  assert.equal(stripBracketedSuffixesAnywhere('Clean Title', ['official audio']), 'Clean Title');
  assert.equal(stripBracketedSuffixesAnywhere('Song [Lyrics] (Official Video)', ['lyrics', 'official video']), 'Song');
});

test('splitArtistTitleOutsideBrackets ignores a " - " inside brackets and accepts ")- "', () => {
  // Real MusisiKaraoke names: no real separator, only one inside the marker.
  assert.equal(splitArtistTitleOutsideBrackets('Not The End Of The World Katy Perry (Karaoke Songs With Lyrics - Original Key)'), null);
  assert.deepEqual(splitArtistTitleOutsideBrackets('Love Is Gone (Acoustic)- Dylan Matthew, SLANDER'), {
    artist: 'Love Is Gone (Acoustic)',
    title: 'Dylan Matthew, SLANDER',
  });
  assert.deepEqual(splitArtistTitleOutsideBrackets('a-ha - Take On Me'), { artist: 'a-ha', title: 'Take On Me' });
  assert.equal(splitArtistTitleOutsideBrackets('Blink-182'), null);
});
