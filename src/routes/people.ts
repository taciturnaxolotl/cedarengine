/** Who is here, where they live, what they are probably studying. */

import { bool, json, notFound, num, q } from "../lib/http";
import { examsFor } from "../model/exams";
import { guessFor } from "../model/guess";
import { scheduleFor, teachingFor } from "../model/schedule";
import { locate } from "../store/campus";
import { booklistTimeline, personTimeline } from "../store/history";
import { peopleStats, personById, roommates, searchPeople } from "../store/people";
import { getPhoto } from "../store/photos";
import type { RouteDef } from "./types";

export const peopleRoutes: RouteDef[] = [
  {
    method: "GET",
    path: "/v1/people",
    tag: "people",
    summary: "Search the directory by name, dorm, department or population",
    query: [
      { name: "q", description: "Name. Two words are read as first then last." },
      { name: "dorm", description: "Dorm name, exact" },
      { name: "department", description: "Department description, exact" },
      { name: "type", description: "Student type: UG, UGO, GS, P4" },
      { name: "class", description: "Class: FR, SO, JR, SR" },
      {
        name: "reunion",
        description: "Reunion class, exact: 2030. Only people whose own page has been fetched.",
      },
      { name: "gone", description: "Include people the directory has stopped listing" },
      {
        name: "fact.*",
        description: "Any fact, exactly: fact.16p.type=INTJ. See /v1/facts/keys for what exists.",
      },
      { name: "has", description: "A fact key they must carry, whatever it says. Repeatable." },
      { name: "limit", description: "1-500, default 25" },
      { name: "offset", description: "Rows to skip" },
    ],
    handler: (_request, url) => {
      // `fact.` is a prefix rather than a fixed list because the whole point of
      // the facts table is that nobody has to edit this file to add a key.
      const facts: Record<string, string> = {};
      for (const [name, value] of url.searchParams) {
        if (name.startsWith("fact.") && value) facts[name.slice("fact.".length)] = value;
      }

      return json({
        people: searchPeople({
          q: q(url, "q"),
          dorm: q(url, "dorm"),
          department: q(url, "department"),
          type: q(url, "type"),
          class: q(url, "class"),
          reunion: q(url, "reunion"),
          facts,
          has: url.searchParams.getAll("has").filter(Boolean),
          includeGone: bool(url, "gone"),
          limit: num(url, "limit"),
          offset: num(url, "offset"),
        }),
      });
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id",
    tag: "people",
    summary: "One person by directory id",
    handler: (request) => {
      const person = personById(request.params.id ?? "");
      if (!person) throw notFound("no such person");
      return json(person);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/major",
    tag: "people",
    summary: "Best guesses at a student's major, from their booklists",
    query: [
      { name: "top", description: "How many guesses, default 3" },
      { name: "year", description: "Catalog year to score against" },
    ],
    handler: (request, url) => {
      const guess = guessFor(request.params.id ?? "", num(url, "top") ?? 3, q(url, "year"));
      if (!guess) throw notFound("no booklist data for that person");
      return json(guess);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/schedule",
    tag: "people",
    summary: "A student's week: the sections their booklist names, with times and rooms",
    query: [
      {
        name: "term",
        description:
          "Term code. Defaults to the current one, or the next once finals end, then the newest held.",
      },
    ],
    handler: (request, url) => {
      const schedule = scheduleFor(request.params.id ?? "", q(url, "term"));
      if (!schedule) throw notFound("no booklist data for that person");
      return json(schedule);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/teaching",
    tag: "people",
    summary: "What a professor teaches: their sections by weekday, with times and rooms",
    query: [
      {
        name: "term",
        description:
          "Term code. Defaults to the current one, or the next once finals end, then the newest they taught.",
      },
    ],
    handler: (request, url) => {
      const teaching = teachingFor(request.params.id ?? "", q(url, "term"));
      if (!teaching) throw notFound("no sections list that person as an instructor");
      return json(teaching);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/exams",
    tag: "people",
    summary:
      "A person's finals week: each section's exam slot and room, plus any clashes. Students from their booklist, instructors from what they teach",
    query: [
      {
        name: "term",
        description: "Term code. Defaults to the current one, then the newest held.",
      },
    ],
    handler: (request, url) => {
      const week = examsFor(request.params.id ?? "", q(url, "term"));
      if (!week) throw notFound("no booklist or teaching load for that person");
      if ("missing" in week) throw notFound(`no exam schedule collected for ${week.missing}`);
      return json(week);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/history",
    tag: "people",
    summary: "Everything that has changed about a person since we first saw them",
    query: [{ name: "limit", description: "Events to return, default 200" }],
    handler: (request, url) => {
      const id = request.params.id ?? "";
      if (!personById(id)) throw notFound("no such person");
      return json({
        directory: personTimeline(id, num(url, "limit")),
        booklists: booklistTimeline(id),
      });
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/location",
    tag: "people",
    summary: "The building a person is listed against, with coordinates",
    handler: (request) => {
      const where = locate(request.params.id ?? "");
      if (!where) throw notFound("no mapped building for that person");
      return json(where);
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/roommates",
    tag: "people",
    summary: "Who the directory lists in the same room, and the same suite",
    handler: (request) => {
      const id = request.params.id ?? "";
      if (!personById(id)) throw notFound("no such person");
      return json(roommates(id));
    },
  },
  {
    method: "GET",
    path: "/v1/people/:id/photo",
    tag: "people",
    summary: "The directory photo, as an image. Needs the extension to have fetched it",
    queryAuth: true,
    handler: (request) => {
      const stored = getPhoto(request.params.id ?? "");
      if (!stored) throw notFound("no photo for that person");
      const etag = `"${stored.hash}"`;
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      // Bun's Response takes a Uint8Array body; the DOM lib's BodyInit type
      // does not list it, so the cast bridges the two.
      return new Response(stored.bytes as unknown as BodyInit, {
        headers: {
          "content-type": stored.contentType,
          "cache-control": "private, max-age=86400",
          etag,
        },
      });
    },
  },
  {
    method: "GET",
    path: "/v1/dorms",
    tag: "people",
    summary: "Population by dorm",
    handler: () => json({ dorms: peopleStats().byDorm }),
  },
];
