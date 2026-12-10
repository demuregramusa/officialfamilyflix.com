import assert from "node:assert/strict";
import { test } from "node:test";
import { isKidsSafeTitle } from "./kids-filter.ts";

test("blocks adult movies and R/TV-MA/TV-14/MA15+/NR ratings", () => {
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Deadpool", rating: "R", genres: ["Action", "Comedy"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Gintama: The Final", rating: "PG-15", genres: ["Action", "Animation", "Comedy"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Sausage Party", rating: "R", genres: ["Animation", "Comedy"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Dark Thriller", rating: "MA15+", genres: ["Family", "Thriller"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Horror Cartoon", rating: "PG", genres: ["Animation", "Horror"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Random NR Film", rating: "NR", genres: ["Family"] }), false);
});

test("blocks adult TV series and non-kids talk shows/crime documentaries", () => {
  assert.equal(isKidsSafeTitle({ kind: "series", name: "The Howard Stern Interview", rating: "8.3", genres: ["Talk-Show"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "India's Daughter", rating: "8.2", genres: ["Biography", "Crime", "Documentary", "History"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "Gordon Ramsay Road Trip", rating: "8", genres: ["Adventure", "Comedy", "Reality-TV"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "I Am Sun Mu", rating: "7.1", genres: ["Animation", "Documentary", "War"] }), false);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "Love After Holidays", rating: "7.1", genres: ["Action", "Drama", "Family", "Talk-Show"] }), false);
});

test("allows genuine kids movies and kids TV shows", () => {
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Bluey", rating: "9.2", genres: ["Animation", "Comedy", "Family"] }), true);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "Spirited Away", rating: "PG", genres: ["Animation", "Family", "Fantasy"] }), true);
  assert.equal(isKidsSafeTitle({ kind: "movie", name: "G Classic", rating: "G", genres: ["Comedy", "Musical"] }), true);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "Chhota Bheem and the Curse of Damyaan", rating: "4.5", genres: ["Action", "Adventure", "Comedy", "Family", "Fantasy"] }), true);
  assert.equal(isKidsSafeTitle({ kind: "series", name: "Hannah Montana 20th Anniversary Special", rating: "6.3", genres: ["Documentary", "Family", "Music", "Talk-Show"] }), true);
});
