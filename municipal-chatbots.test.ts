import assert from "node:assert/strict";
import test from "node:test";
import {
  loadMunicipalChatbotsSnapshot,
  municipalChatbotDirectoryEntry,
  municipalChatbotsToContacts,
  parseGovbotMunicipalChatbots,
} from "./municipal-chatbots.ts";

test("parseGovbotMunicipalChatbots extracts regions, prefectures, municipalities, labels, and notes safely", () => {
  const sample = {
    nextInquiryList: [
      {
        id: "01#01",
        content: "自治体のチャットボットを探す",
        nextInquiryList: [
          {
            id: "01#01#01",
            content: "関東甲信越",
            nextInquiryList: [
              {
                id: "01#01#01#01",
                content: "山梨県",
                nextInquiryList: [
                  {
                    id: "01#01#01#01#01",
                    content: "甲斐市",
                    answerMessage: [
                      "お調べの自治体のチャットボットは次のとおりです。なお、これから先は、外部のサイトに移動します。",
                      "▸かいさぽなび",
                      "悩み事に応じた相談窓口を探すツールです。",
                      "▸スマートフォンにて操作する方は<こちら,https://liff.line.me/example?id=1 >から",
                      "※　利用にはLINEの友だち登録が必要です。",
                      "▸パソコンにて操作する方は<こちら,https://example.lg.jp/web>から",
                      "▸危険なリンク<不正,javascript:alert(1)>",
                    ].join("\n"),
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const snapshot = parseGovbotMunicipalChatbots(sample, "2026-12-20T00:00:00.000Z");
  assert.equal(snapshot.entries.length, 1);
  const [entry] = snapshot.entries;
  assert.equal(entry.region, "関東甲信越");
  assert.equal(entry.prefecture, "山梨県");
  assert.equal(entry.municipality, "甲斐市");
  assert.deepEqual(entry.links, [
    { label: "かいさぽなび（スマートフォン向け）", url: "https://liff.line.me/example?id=1" },
    { label: "かいさぽなび（パソコン向け）", url: "https://example.lg.jp/web" },
  ]);
  assert.deepEqual(entry.notes, ["利用にはLINEの友だち登録が必要です。"]);
  assert.equal(entry.description, "かいさぽなび\n悩み事に応じた相談窓口を探すツールです。");

  const contacts = municipalChatbotsToContacts(snapshot);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].sourceKind, "municipal-chatbot");
  assert.equal(contacts[0].name, "山梨県 甲斐市のチャットボット");
  assert.equal(contacts[0].sourceUrl, "https://www.govbot.go.jp/#/");
  assert.match(contacts[0].service, /かいさぽなび（スマートフォン向け）/);
  assert.equal(contacts[0].channels[0].kind, "chat");

  const directory = municipalChatbotDirectoryEntry(snapshot);
  assert.equal(directory.kind, "directory");
  assert.equal(directory.url, "https://www.govbot.go.jp/#/");
  assert.match(directory.answer, /1都道府県・1自治体/);
  assert.match(directory.answer, /チャットで/);
});

test("source-snapshots/municipal-chatbots.json contains verified Govbot municipal directory", () => {
  const snapshot = loadMunicipalChatbotsSnapshot();
  const regions = new Set(snapshot.entries.map((entry) => entry.region));
  const prefectures = new Set(snapshot.entries.map((entry) => entry.prefecture));
  const links = snapshot.entries.flatMap((entry) => entry.links);

  assert.equal(regions.size, 7);
  assert.equal(prefectures.size, 43);
  assert.equal(snapshot.entries.length, 137);
  assert.equal(links.length, 155);
  assert.ok(links.every((link) => /^https?:\/\//.test(link.url)));
  assert.ok(links.every((link) => link.label.length >= 3 && link.label !== "こちら"));
});
