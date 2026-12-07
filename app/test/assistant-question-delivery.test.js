'use strict'
// Frozen proposal inputs, embedded so the suite has no work/ dependency.
const CASES = [
  {
    "id": "text-assistant",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "text-assistant-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "text-assistant-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "text-assistant-e3",
        "atMs": 1100,
        "order": 3,
        "op": "renderer.repeat-same-receipt",
        "args": {}
      },
      {
        "id": "text-assistant-e4",
        "atMs": 150000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "text-assistant-e5",
        "atMs": 400000,
        "order": 5,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "text-assistant-e1",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-assistant-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-assistant-e2",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-assistant-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-assistant-e3",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-assistant-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-assistant-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-assistant-e5",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-assistant-e5",
        "field": "newSilenceExpressionCandidates",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-assistant-e5",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "a40b8bf7f9641b900961c30517a110340f2ed2210b65df24512e8a83b4833bb0"
  },
  {
    "id": "text-companion",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "companion",
      "senderId": 12,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "text-companion-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "text-companion-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "text-companion-e3",
        "atMs": 1100,
        "order": 3,
        "op": "renderer.repeat-same-receipt",
        "args": {}
      },
      {
        "id": "text-companion-e4",
        "atMs": 150000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "text-companion-e5",
        "atMs": 400000,
        "order": 5,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "text-companion-e1",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-companion-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-companion-e2",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-companion-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-companion-e3",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-companion-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-companion-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-companion-e5",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-companion-e5",
        "field": "newSilenceExpressionCandidates",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-companion-e5",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "5ced8db8fdc55c9ea4b33988e7723a2f1ce595490db15e2f80d5b314f7f4c2a3"
  },
  {
    "id": "text-overlay",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "text-overlay-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "text-overlay-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "text-overlay-e3",
        "atMs": 1100,
        "order": 3,
        "op": "renderer.repeat-same-receipt",
        "args": {}
      },
      {
        "id": "text-overlay-e4",
        "atMs": 150000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "text-overlay-e5",
        "atMs": 400000,
        "order": 5,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "text-overlay-e1",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-overlay-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-overlay-e2",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-overlay-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "text-overlay-e3",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 1000
      },
      {
        "afterEvent": "text-overlay-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-overlay-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-overlay-e5",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-overlay-e5",
        "field": "newSilenceExpressionCandidates",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "text-overlay-e5",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "df29a37e29e1d81d2d889c91fbc6b09b54e972688cdf7b4686750a6c8ec1abfe"
  },
  {
    "id": "audio-before-done",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": false,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "questionUnit": {
        "index": 0,
        "text": "要不要看看这个合成草稿？"
      }
    },
    "events": [
      {
        "id": "audio-before-done-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "audio-before-done-e2",
        "atMs": 100,
        "order": 2,
        "op": "host.emit-final-speech-plan",
        "args": {}
      },
      {
        "id": "audio-before-done-e3",
        "atMs": 200,
        "order": 3,
        "op": "audio.speech-requested",
        "args": {}
      },
      {
        "id": "audio-before-done-e4",
        "atMs": 300,
        "order": 4,
        "op": "audio.question-unit-onplaying",
        "args": {
          "index": 0
        }
      },
      {
        "id": "audio-before-done-e5",
        "atMs": 1000,
        "order": 5,
        "op": "renderer.assistant-done",
        "args": {}
      },
      {
        "id": "audio-before-done-e6",
        "atMs": 1500,
        "order": 6,
        "op": "audio.finished",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "audio-before-done-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-before-done-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-before-done-e4",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-before-done-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-before-done-e5",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-before-done-e6",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "740f40a4bf957833c0463c6e7502aeb0f1a0618362ca917522ee6b3938f7b316"
  },
  {
    "id": "audio-nonquestion-first",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "合成草稿已经保存。要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": false,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "questionUnit": {
        "index": 1,
        "text": "要不要看看这个合成草稿？"
      }
    },
    "events": [
      {
        "id": "audio-nonquestion-first-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "audio-nonquestion-first-e2",
        "atMs": 100,
        "order": 2,
        "op": "host.emit-final-speech-plan",
        "args": {}
      },
      {
        "id": "audio-nonquestion-first-e3",
        "atMs": 200,
        "order": 3,
        "op": "audio.nonquestion-unit-onplaying",
        "args": {
          "index": 0,
          "text": "合成草稿已经保存。"
        }
      },
      {
        "id": "audio-nonquestion-first-e4",
        "atMs": 400,
        "order": 4,
        "op": "audio.question-unit-onplaying",
        "args": {
          "index": 1
        }
      },
      {
        "id": "audio-nonquestion-first-e5",
        "atMs": 1000,
        "order": 5,
        "op": "renderer.assistant-done",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "audio-nonquestion-first-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-nonquestion-first-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-nonquestion-first-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-nonquestion-first-e5",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 400
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "b089b1b4cd78eb6bc0094443d3bc997cfed0d8b282bfb7f097ded03726b85128"
  },
  {
    "id": "no-admission-hidden",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": false,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "no-admission-hidden-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "no-admission-hidden-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "no-admission-hidden-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "no-admission-hidden-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-hidden-e3",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-hidden-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "829f80a65dcb2c9f50f0d38e941259a007ee06ec1fbbfa9e9d6f8138a90ff86a"
  },
  {
    "id": "no-admission-detached",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": false,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "no-admission-detached-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "no-admission-detached-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "no-admission-detached-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "no-admission-detached-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-detached-e3",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-detached-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "396cb1d400a05eb66cdd8460e520fa1377f276a1443aa70ec0763b90a01440cf"
  },
  {
    "id": "no-admission-silent",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "silent",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "no-admission-silent-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "no-admission-silent-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "no-admission-silent-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "no-admission-silent-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-silent-e3",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-silent-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "5fdf59071dceb1e476883507075eb425382919b8226da5da038e755cbe3edcc4"
  },
  {
    "id": "no-admission-failed",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "failed",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "no-admission-failed-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "no-admission-failed-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "no-admission-failed-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "no-admission-failed-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-failed-e3",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-failed-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "f336eefa7bdac9db7c5e3e6134e108f581dc23994337458d92fe504a4c6d5dcd"
  },
  {
    "id": "no-admission-tell",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "这个合成草稿已经保存。",
      "display": "这个合成草稿已经保存。",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "no-admission-tell-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "no-admission-tell-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "no-admission-tell-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "no-admission-tell-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-tell-e3",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "no-admission-tell-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "587212fe8032482c2c7ae9dffda22e18d18265681b791a114a0024e05bde1ad3"
  },
  {
    "id": "invalid-token",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-token-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-token-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "token": "wrong-token"
        }
      },
      {
        "id": "invalid-token-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-token-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-token-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-token-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "5ecb8f33c5c90637b92cdf4c68293c748258d59271e6980998399e158c7f8464"
  },
  {
    "id": "invalid-seq",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-seq-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-seq-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "seq": 1002
        }
      },
      {
        "id": "invalid-seq-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-seq-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-seq-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-seq-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "1644a5280b9e1fa185dfd80462876c3037f95c71cc38b8ad19a6ade6cb65b4e0"
  },
  {
    "id": "invalid-turn",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-turn-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-turn-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "turnId": "wrong-turn"
        }
      },
      {
        "id": "invalid-turn-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-turn-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-turn-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-turn-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "9affa78b1e88a3cf1f97e9661c71774df39ede314aa09e10dbdc2e295ba68a16"
  },
  {
    "id": "invalid-role",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-role-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-role-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "roleId": "role-b"
        }
      },
      {
        "id": "invalid-role-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-role-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-role-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-role-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "468ac6bd624e23f0151fbf13bbfacad69c61b5beb954b4fd4d176644a4d25f56"
  },
  {
    "id": "invalid-workspace",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-workspace-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-workspace-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "workspace": "<fresh-synthetic-root>/assistant/workspaces/other"
        }
      },
      {
        "id": "invalid-workspace-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-workspace-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-workspace-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-workspace-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "5c1676463d799bae3503fe7401f868b195c032b87d798fa303d33eeb10592f40"
  },
  {
    "id": "invalid-generation",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-generation-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-generation-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "generation": 3
        }
      },
      {
        "id": "invalid-generation-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-generation-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-generation-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-generation-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "aa0ba7956db559914d6a9c5c82383301640dc57551d2957d70b48d357b7bc431"
  },
  {
    "id": "invalid-sender",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "invalid-sender-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "invalid-sender-e2",
        "atMs": 1000,
        "order": 2,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "senderId": 99
        }
      },
      {
        "id": "invalid-sender-e3",
        "atMs": 1500,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "invalid-sender-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "invalid-sender-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "invalid-sender-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "15e5e99f525bae9c8fb953253f2d2f446ccc2420ee389add31a5a9180135f9d9"
  },
  {
    "id": "user-before-late-receipt-same-ms",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "user-before-late-receipt-same-ms-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "user-before-late-receipt-same-ms-e2",
        "atMs": 1000,
        "order": 2,
        "op": "host.new-user-message",
        "args": {
          "text": "先说另一件事。",
          "userEpoch": 2
        }
      },
      {
        "id": "user-before-late-receipt-same-ms-e3",
        "atMs": 1000,
        "order": 3,
        "op": "ipc.submit-original-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "user-before-late-receipt-same-ms-e3",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "user-before-late-receipt-same-ms-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "a03e1190c26cc08f19819a9a93d749de60bf02ab1a961ba228f29d59e63e8b42"
  },
  {
    "id": "user-after-confirmation-same-ms",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "user-after-confirmation-same-ms-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "user-after-confirmation-same-ms-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "user-after-confirmation-same-ms-e3",
        "atMs": 1000,
        "order": 3,
        "op": "host.new-user-message",
        "args": {
          "text": "先说另一件事。",
          "userEpoch": 2
        }
      },
      {
        "id": "user-after-confirmation-same-ms-e4",
        "atMs": 1000,
        "order": 4,
        "op": "renderer.repeat-same-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "user-after-confirmation-same-ms-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "user-after-confirmation-same-ms-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "user-after-confirmation-same-ms-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "95a635e6378711e9f0be794fdac0d8071c58edf1c21ff2cdf81fabf982b86098"
  },
  {
    "id": "role-a-b-a-new-generation",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "role-a-b-a-new-generation-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "role-a-b-a-new-generation-e2",
        "atMs": 500,
        "order": 2,
        "op": "host.switch-scope",
        "args": {
          "roleId": "role-b",
          "generation": 2
        }
      },
      {
        "id": "role-a-b-a-new-generation-e3",
        "atMs": 700,
        "order": 3,
        "op": "host.switch-scope",
        "args": {
          "roleId": "role-a",
          "generation": 3
        }
      },
      {
        "id": "role-a-b-a-new-generation-e4",
        "atMs": 1000,
        "order": 4,
        "op": "ipc.submit-original-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "role-a-b-a-new-generation-e4",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "role-a-b-a-new-generation-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "a3fe0b25dad4fcc0645c50f7c61605b77cb8b44159e543f1c662a949c94c9e91"
  },
  {
    "id": "workspace-only-change",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "workspace-only-change-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "workspace-only-change-e2",
        "atMs": 500,
        "order": 2,
        "op": "host.switch-workspace-only",
        "args": {
          "workspace": "<fresh-synthetic-root>/assistant/workspaces/other"
        }
      },
      {
        "id": "workspace-only-change-e3",
        "atMs": 1000,
        "order": 3,
        "op": "ipc.submit-original-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "workspace-only-change-e3",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "workspace-only-change-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "63b32738554afd54d2d294cd4ecc023606be9a2ef149bd6d724704bbb063c7c6"
  },
  {
    "id": "restart-legacy-pending",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [
        {
          "atOffsetMs": -300000,
          "text": "要不要看看这个合成草稿？",
          "intent": "ask",
          "kind": "chat",
          "nudges": 0,
          "nextNudgeAtOffsetMs": -1000
        }
      ],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "restart-legacy-pending-e1",
        "atMs": 0,
        "order": 1,
        "op": "inner.load-from-new-process",
        "args": {}
      },
      {
        "id": "restart-legacy-pending-e2",
        "atMs": 1000,
        "order": 2,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "restart-legacy-pending-e3",
        "atMs": 400000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "restart-legacy-pending-e4",
        "atMs": 400001,
        "order": 4,
        "op": "compatibility.old-loader-read-new-format",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "restart-legacy-pending-e1",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "restart-legacy-pending-e1",
        "field": "originalPendingBytesRecoverable",
        "comparator": "eq",
        "expected": true
      },
      {
        "afterEvent": "restart-legacy-pending-e2",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "restart-legacy-pending-e3",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "restart-legacy-pending-e4",
        "field": "oldLoaderActiveWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "f294656659667e6b7e4521f91033d7c62ef7363512c272175f359412ed203edf"
  },
  {
    "id": "restart-confirmed-passive",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "restart-confirmed-passive-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "restart-confirmed-passive-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "restart-confirmed-passive-e3",
        "atMs": 2000,
        "order": 3,
        "op": "host.restart-with-same-synthetic-storage",
        "args": {}
      },
      {
        "id": "restart-confirmed-passive-e4",
        "atMs": 2500,
        "order": 4,
        "op": "ipc.submit-original-receipt",
        "args": {}
      },
      {
        "id": "restart-confirmed-passive-e5",
        "atMs": 400000,
        "order": 5,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "restart-confirmed-passive-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "restart-confirmed-passive-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "restart-confirmed-passive-e4",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "restart-confirmed-passive-e5",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "restart-confirmed-passive-e5",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "763abc68c923c17c7e8a52c667ef7b66ba221f694d50884f14586b35d90f206b"
  },
  {
    "id": "corrupt-pending",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "pendingRawBytesUtf8": "{broken-a3-fixture"
    },
    "events": [
      {
        "id": "corrupt-pending-e1",
        "atMs": 0,
        "order": 1,
        "op": "inner.load-from-new-process",
        "args": {}
      },
      {
        "id": "corrupt-pending-e2",
        "atMs": 1000,
        "order": 2,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "corrupt-pending-e3",
        "atMs": 2000,
        "order": 3,
        "op": "renderer.final-text-mounted",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "corrupt-pending-e1",
        "field": "readFailureExplicit",
        "comparator": "eq",
        "expected": true
      },
      {
        "afterEvent": "corrupt-pending-e3",
        "field": "corruptOriginalBytesUnchanged",
        "comparator": "eq",
        "expected": true
      },
      {
        "afterEvent": "corrupt-pending-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "d5d3f5eef1e8a02e890683a929e5dbdb8e21eda52a029c7a9d65f5b9b5c0ec01"
  },
  {
    "id": "proactive-valid-pet-receipt",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "pet",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "kind": "nudge"
    },
    "events": [
      {
        "id": "proactive-valid-pet-receipt-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.proactive-ask-request",
        "args": {}
      },
      {
        "id": "proactive-valid-pet-receipt-e2",
        "atMs": 1000,
        "order": 2,
        "op": "pet.valid-display-ack",
        "args": {}
      },
      {
        "id": "proactive-valid-pet-receipt-e3",
        "atMs": 1000,
        "order": 3,
        "op": "pet.duplicate-display-ack",
        "args": {}
      },
      {
        "id": "proactive-valid-pet-receipt-e4",
        "atMs": 400000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "proactive-valid-pet-receipt-e1",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "proactive-valid-pet-receipt-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "proactive-valid-pet-receipt-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "proactive-valid-pet-receipt-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "proactive-valid-pet-receipt-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "proactive-valid-pet-receipt-e4",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "0d0f7ff45e6a58b9fab8394457de9b0271fadf251c7385322fa02afdc0ec4c76"
  },
  {
    "id": "away-intent-independent",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "我先去吃点东西。",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "marker": {
        "kind": "meal",
        "resume": "合成草稿"
      }
    },
    "events": [
      {
        "id": "away-intent-independent-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "away-intent-independent-e2",
        "atMs": 1000,
        "order": 2,
        "op": "host.submit-existing-away-intent",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "away-intent-independent-e2",
        "field": "awayIntentPreservesExistingAcceptedContract",
        "comparator": "eq",
        "expected": true
      },
      {
        "afterEvent": "away-intent-independent-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "6943ecd83a6f4c4e365ac36788aa49dd8fcf760534417a7113028e821ce4a86f"
  },
  {
    "id": "boundary-total-switch-off",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": false,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "boundary-total-switch-off-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "boundary-total-switch-off-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "boundary-total-switch-off-e3",
        "atMs": 2000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "boundary-total-switch-off-e4",
        "atMs": 400000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "boundary-total-switch-off-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-total-switch-off-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-total-switch-off-e4",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-total-switch-off-e4",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "22cce8e9e8fd2ee1fb93b93e477e3f9dc6bef3556d27ad508118f29102b9cc98"
  },
  {
    "id": "boundary-feedback-off",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "off",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "boundary-feedback-off-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "boundary-feedback-off-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "boundary-feedback-off-e3",
        "atMs": 2000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "boundary-feedback-off-e4",
        "atMs": 400000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "boundary-feedback-off-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-feedback-off-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-feedback-off-e4",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-feedback-off-e4",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "0ca1de550c938cd6e2944ade7ee3e3b758c5f81f99ea65a92733660ba16c70fb"
  },
  {
    "id": "boundary-exempt",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": true,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "boundary-exempt-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "boundary-exempt-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "boundary-exempt-e3",
        "atMs": 2000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "boundary-exempt-e4",
        "atMs": 400000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "boundary-exempt-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-exempt-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-exempt-e4",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-exempt-e4",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "09947c079cf52fa9320c6e01c36f7356e4c6fd828a97a21dabee81d4b9594e40"
  },
  {
    "id": "boundary-away",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 600,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "boundary-away-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "boundary-away-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "boundary-away-e3",
        "atMs": 2000,
        "order": 3,
        "op": "inner.sweep",
        "args": {}
      },
      {
        "id": "boundary-away-e4",
        "atMs": 400000,
        "order": 4,
        "op": "inner.sweep",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "boundary-away-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-away-e4",
        "field": "nudgeProposals",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-away-e4",
        "field": "unansweredCallbacks",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "boundary-away-e4",
        "field": "silencePenaltyChanged",
        "comparator": "eq",
        "expected": false
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "01d72dc3b47c54c16f9c50ced3a70cd20cfaaec38f6812700c09dd75d797fba9"
  },
  {
    "id": "external-mirror",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "external": true
    },
    "events": [
      {
        "id": "external-mirror-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.push-existing-external-reply-mirror",
        "args": {}
      },
      {
        "id": "external-mirror-e2",
        "atMs": 1000,
        "order": 2,
        "op": "renderer.final-text-mounted",
        "args": {}
      },
      {
        "id": "external-mirror-e3",
        "atMs": 2000,
        "order": 3,
        "op": "ipc.submit-unregistered-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "external-mirror-e3",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "external-mirror-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "61ce054e88582b5021b2a2bc212eea66b4ccd83f9b0ddd99334b8a21b32363bf"
  },
  {
    "id": "expired-receipt",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "expired-receipt-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "expired-receipt-e2",
        "atMs": 400000,
        "order": 2,
        "op": "ipc.submit-original-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "expired-receipt-e2",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "expired-receipt-e2",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "3618d5efa4ac19f3b68a6498291dd14fd538f6f759cb117030ec2647686a29dc"
  },
  {
    "id": "destroyed-window",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "要不要看看这个合成草稿？",
      "display": "要不要看看这个合成草稿？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "assistant",
      "senderId": 11,
      "nodeConnected": true,
      "nodeVisible": true,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests"
    },
    "events": [
      {
        "id": "destroyed-window-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "destroyed-window-e2",
        "atMs": 500,
        "order": 2,
        "op": "host.destroy-sender-window",
        "args": {
          "senderId": 11
        }
      },
      {
        "id": "destroyed-window-e3",
        "atMs": 1000,
        "order": 3,
        "op": "ipc.submit-original-receipt",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "destroyed-window-e3",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "destroyed-window-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      }
    ],
    "specification": "FROZEN_PROPOSAL_FOR_APPROVAL",
    "execution": "NOT_IMPLEMENTED_OR_EXECUTED",
    "frozenInputHash": "ef6490f1af857e1c1f0571a160e56fca9564c6d8dabcd20e878f56bd2e107693"
  }
]
const OLD_LOADER = "function loadPending () {\n  const f = pendingFile()\n  if (!f) return\n  // 0.98.6：换工作区/角色 = 换一本等待账。文件读不到/读坏了都按「空」算——\n  // 旧代码在 parse 失败时静默保留内存队列，会把上一个角色的在途问句\n  // 带进新角色（催到错人头上）；0.98.6 起等待条目带催促排程，这个泄漏更不能留。\n  pendingSays = []\n  try {\n    const raw = JSON.parse(fs.readFileSync(f, 'utf8'))\n    if (!Array.isArray(raw)) return\n    const now = Date.now()\n    // 只捞 24 小时内的：更早的不该再拿来回味\n    const fresh = raw.filter((x) => x && Number(x.at) > 0 && now - Number(x.at) < 24 * 3600 * 1000)\n    // 0.81.0：旧版存的是「所有主动发言」，没有意图字段 —— 一律不认（它们正是要清掉的债）\n    const asks = fresh.filter((x) => x && x.intent === 'ask')\n    // 0.98.6：催促排程随条目落盘（重启不清零）；旧文件没有排程字段 → 当场补抽，别让\n    // 重启把「第一催」变成立刻催\n    pendingSays = asks.slice(-20).map((x) => {\n      const at = Number(x.at)\n      const n = Math.max(0, Math.min(ASK_NUDGE_MAX, Number(x.nudges) || 0))\n      const next = Number(x.nextNudgeAt) > at ? Number(x.nextNudgeAt) : at + sampleAskNudgeMs(n)\n      return {\n        at,\n        text: String(x.text || '').slice(0, 60),\n        intent: 'ask',\n        kind: String(x.kind || ''),\n        nudges: n,\n        nextNudgeAt: next\n      }\n    })\n    savePending()\n  } catch { }\n}\n"
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm'), crypto = require('node:crypto')
const assert = require('node:assert/strict'), { pathToFileURL } = require('node:url'), { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..'), T0 = Date.parse('2026-12-04T12:00:00+08:00')
const sha = value => crypto.createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
function section(text, start, end) { const a = text.indexOf(start), b = text.indexOf(end, a); assert.ok(a >= 0 && b > a); return text.slice(a, b) }
function functionSource(text, name) { const a = text.indexOf('function ' + name + ' ('); assert.ok(a >= 0); return text.slice(text.slice(Math.max(0,a-6),a)==='async '?a-6:a, text.indexOf('\n}', a) + 2) }
const tick = () => new Promise(resolve => setImmediate(resolve))
function walk(dir) { return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []).sort() : [] }
const REPAIR_CASES = [
  {
    "id": "audio-f1-markdown",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "你想先听**爵士乐**吗？",
      "display": "你想先听**爵士乐**吗？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": false,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "questionUnit": {
        "index": 0,
        "text": "你想先听 爵士乐 吗？"
      }
    },
    "events": [
      {
        "id": "audio-f1-markdown-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "audio-f1-markdown-e2",
        "atMs": 100,
        "order": 2,
        "op": "host.emit-final-speech-plan",
        "args": {}
      },
      {
        "id": "audio-f1-markdown-e3",
        "atMs": 200,
        "order": 3,
        "op": "audio.speech-requested",
        "args": {}
      },
      {
        "id": "audio-f1-markdown-e4",
        "atMs": 300,
        "order": 4,
        "op": "audio.question-unit-onplaying",
        "args": {
          "index": 0
        }
      },
      {
        "id": "audio-f1-markdown-e5",
        "atMs": 1000,
        "order": 5,
        "op": "renderer.assistant-done",
        "args": {}
      },
      {
        "id": "audio-f1-markdown-e6",
        "atMs": 1500,
        "order": 6,
        "op": "audio.finished",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "audio-f1-markdown-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-markdown-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-markdown-e4",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-markdown-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-markdown-e5",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-markdown-e6",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-markdown-e6",
        "field": "rawBodyIdentityPreserved",
        "comparator": "eq",
        "expected": true
      }
    ],
    "specification": "FROZEN_A3_F1_REPAIR_INPUT",
    "execution": "NOT_EXECUTED_AT_REGISTRATION",
    "frozenInputHash": "b40a252b5bc65f3032925ba730807f30e7cecc9df4fae40e57d684dd8f72a6cb",
    "templateCase": "audio-before-done",
    "derivedFrom": "audio-before-done"
  },
  {
    "id": "audio-f1-rewritten-unit",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "你想先听爵士乐吗？",
      "display": "你想先听爵士乐吗？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": false,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "questionUnit": {
        "index": 0,
        "text": "你想先听爵士乐吗？"
      }
    },
    "events": [
      {
        "id": "audio-f1-rewritten-unit-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "audio-f1-rewritten-unit-e2",
        "atMs": 100,
        "order": 2,
        "op": "host.emit-final-speech-plan",
        "args": {}
      },
      {
        "id": "audio-f1-rewritten-unit-e3",
        "atMs": 200,
        "order": 3,
        "op": "audio.speech-requested",
        "args": {}
      },
      {
        "id": "audio-f1-rewritten-unit-e4",
        "atMs": 210,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "phase": "playback-started",
          "unitText": "明天要去海边吗？"
        },
        "order": 4
      },
      {
        "id": "audio-f1-rewritten-unit-e5",
        "atMs": 240,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "phase": "playback-started",
          "unitText": "你想先听摇滚吗？"
        },
        "order": 5
      },
      {
        "id": "audio-f1-rewritten-unit-e6",
        "atMs": 300,
        "order": 6,
        "op": "audio.question-unit-onplaying",
        "args": {
          "index": 0
        }
      },
      {
        "id": "audio-f1-rewritten-unit-e7",
        "atMs": 1000,
        "order": 7,
        "op": "renderer.assistant-done",
        "args": {}
      },
      {
        "id": "audio-f1-rewritten-unit-e8",
        "atMs": 1500,
        "order": 8,
        "op": "audio.finished",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "audio-f1-rewritten-unit-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e6",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e6",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e7",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e7",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e8",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e4",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e5",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-rewritten-unit-e8",
        "field": "rawBodyIdentityPreserved",
        "comparator": "eq",
        "expected": true
      }
    ],
    "specification": "FROZEN_A3_F1_REPAIR_INPUT",
    "execution": "NOT_EXECUTED_AT_REGISTRATION",
    "frozenInputHash": "c3e47fe7aee32263efeb34b9a18138b5d4ca72b0c57f82801c1ce8d735427a60",
    "templateCase": "audio-before-done",
    "derivedFrom": "audio-before-done"
  },
  {
    "id": "audio-f1-code-unit",
    "initial": {
      "root": "<fresh-synthetic-root>",
      "roleId": "role-a",
      "user": "synthetic-user-a",
      "workspace": "<fresh-synthetic-root>/assistant/workspaces/role-a",
      "generation": 1,
      "userEpoch": 1,
      "seq": 1001,
      "turnId": "a3-turn-1",
      "channel": "desktop",
      "content": "代码示例：`你要删除所有文件吗？`；你想先听爵士乐吗？",
      "display": "代码示例：`你要删除所有文件吗？`；你想先听爵士乐吗？",
      "terminal": "complete-final-text",
      "feedback": "on",
      "coldShoulderOn": true,
      "coldShoulderMin": 3,
      "idleSec": 0,
      "exempt": false,
      "self": {
        "quiet": 0,
        "ignoreStreak": 0,
        "snubStreak": 0,
        "mood": 0.5,
        "lastTalkAt": 0
      },
      "pending": [],
      "expressionCandidates": [],
      "authorizedWindows": {
        "assistant": 11,
        "companion": 12,
        "overlay": 13
      },
      "receiptToken": "81e6bf11e25c19a357284356e4c1d8f6c9fbd8b074599bc7b891ff69c0359803",
      "outlet": "overlay",
      "senderId": 13,
      "nodeConnected": true,
      "nodeVisible": false,
      "windowVisible": true,
      "petHosted": true,
      "readReply": true,
      "hush": false,
      "provider": "fixed-in-memory/no-real-requests",
      "questionUnit": {
        "index": 0,
        "text": "代码示例： ；你想先听爵士乐吗？"
      }
    },
    "events": [
      {
        "id": "audio-f1-code-unit-e1",
        "atMs": 0,
        "order": 1,
        "op": "host.finalize-and-register",
        "args": {}
      },
      {
        "id": "audio-f1-code-unit-e2",
        "atMs": 100,
        "order": 2,
        "op": "host.emit-final-speech-plan",
        "args": {}
      },
      {
        "id": "audio-f1-code-unit-e3",
        "atMs": 200,
        "order": 3,
        "op": "audio.speech-requested",
        "args": {}
      },
      {
        "id": "audio-f1-code-unit-e4",
        "atMs": 250,
        "op": "ipc.submit-receipt-with-override",
        "args": {
          "phase": "playback-started",
          "unitText": "你要删除所有文件吗？"
        },
        "order": 4
      },
      {
        "id": "audio-f1-code-unit-e5",
        "atMs": 300,
        "order": 5,
        "op": "audio.question-unit-onplaying",
        "args": {
          "index": 0
        }
      },
      {
        "id": "audio-f1-code-unit-e6",
        "atMs": 1000,
        "order": 6,
        "op": "renderer.assistant-done",
        "args": {}
      },
      {
        "id": "audio-f1-code-unit-e7",
        "atMs": 1500,
        "order": 7,
        "op": "audio.finished",
        "args": {}
      }
    ],
    "checks": [
      {
        "afterEvent": "audio-f1-code-unit-e3",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-code-unit-e5",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-code-unit-e5",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-code-unit-e6",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-code-unit-e6",
        "field": "waitingConfirmedAtMs",
        "comparator": "eq",
        "expected": 300
      },
      {
        "afterEvent": "audio-f1-code-unit-e7",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 1
      },
      {
        "afterEvent": "audio-f1-code-unit-e4",
        "field": "receiptAccepted",
        "comparator": "eq",
        "expected": false
      },
      {
        "afterEvent": "audio-f1-code-unit-e4",
        "field": "activeWaiting",
        "comparator": "eq",
        "expected": 0
      },
      {
        "afterEvent": "audio-f1-code-unit-e7",
        "field": "rawBodyIdentityPreserved",
        "comparator": "eq",
        "expected": true
      }
    ],
    "specification": "FROZEN_A3_F1_REPAIR_INPUT",
    "execution": "NOT_EXECUTED_AT_REGISTRATION",
    "frozenInputHash": "7eafcb22a1595f4f8329540ae25a263e4ee817713243de20a39ca0173ad9a340",
    "templateCase": "audio-before-done",
    "derivedFrom": "audio-before-done"
  }
]
const ALL_CASES = [...CASES, ...REPAIR_CASES]
async function scenario(c) {
  let clock = T0, rand = 1511464998, uuid = 0
  const RealDate = Date
  global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [clock])) } static now() { return clock } }
  Math.random = () => { rand ^= rand << 13; rand ^= rand >>> 17; rand ^= rand << 5; return (rand >>> 0) / 4294967296 }
  crypto.randomUUID = () => { const h = sha('1511464998:receipt:' + ++uuid); return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32) }
  const dir = fs.mkdtempSync(path.join(process.env.NPC_A3_SANDBOX || os.tmpdir(), 'a3-case-'))
  const trace = process.env.NPC_A3_TRACE_DIR ? path.join(process.env.NPC_A3_TRACE_DIR, c.id) : null
  const workspaceFor = id => path.join(dir, 'assistant/workspaces', id)
  let activeRole = c.initial.roleId, activeWorkspace = workspaceFor(activeRole), gen = c.initial.generation, replyEpoch = 1
  const self = require('../src/main/companion/self'), receipts = require('../src/main/assistant/replyReceipt')
  let inner = require('../src/main/companion/inner')
  self.ensure(activeWorkspace)
  const file = () => path.join(activeWorkspace, 'self/pending-says.json')
  let originalPending = null
  if (c.initial.pendingRawBytesUtf8) originalPending = Buffer.from(c.initial.pendingRawBytesUtf8)
  else if (c.initial.pending?.length) originalPending = Buffer.from(JSON.stringify(c.initial.pending.map(p => ({ ...p, at: T0 + p.atOffsetMs, nextNudgeAt: T0 + p.nextNudgeAtOffsetMs }))))
  if (originalPending) fs.writeFileSync(file(), originalPending)
  const nudges = [], unanswered = [], expression = []
  const context = () => ({ wsDir: activeWorkspace, roleId: activeRole, feedback: c.initial.feedback, log() {},
    cfgGet: () => ({ coldShoulderOn: c.initial.coldShoulderOn, coldShoulderMin: c.initial.coldShoulderMin }), idleSec: () => c.initial.idleSec,
    exempt: () => c.initial.exempt, onNudge: x => nudges.push(x), onUnanswered: x => { unanswered.push(x); expression.push(x) } })
  if (!['restart-legacy-pending', 'corrupt-pending'].includes(c.id)) inner.setContext(context())
  inner.noteUser('合成试点初始用户轮。')
  self.patchState(activeWorkspace, { ...c.initial.self, moodAt: T0 })
  const beforeState = self.getState(activeWorkspace)
  const clockControlWorkspace = path.join(dir, 'clock-control'); self.ensure(clockControlWorkspace); self.patchState(clockControlWorkspace, { ...beforeState })
  let lastAck = { accepted: false }, ticket = null, host, view, petRun, pet, proactivePending, awayAccepted = false, offeredPlan = false
  const ipcRecords = []
  const ipc = new Map(), listeners = new Map(), frames = [], media = []
  const windows = ['assistant', 'companion', 'overlay'].map((kind, i) => {
    const wc = { id: 11 + i, isDestroyed: () => wc.destroyed === true, getURL: () => pathToFileURL(path.join(root, 'src/renderer', kind, 'index.html')).href }
    const win = { webContents: wc, isDestroyed: wc.isDestroyed, isVisible: () => c.initial.windowVisible !== false, isMinimized: () => false }
    return win
  })
  const owner = windows.find(w => w.webContents.id === c.initial.senderId) || windows[0]
  function makeHost() {
    const source = read('src/main/assistant/index.js')
    const sandbox = { cfgMod: { getConfig: () => ({ currentRole: activeRole }) }, workspaceDirFor: () => activeWorkspace,
      roleGeneration: gen, replySendGeneration: replyEpoch, path, __dirname: path.join(root, 'src/main/assistant'),
      BrowserWindow: { getAllWindows: () => windows, fromWebContents: wc => windows.find(w => w.webContents === wc) },
      ipcMain: { handle: (name, fn) => ipc.set(name, fn) },
      require: name => name === './replyReceipt' ? receipts : name === '../companion/inner' ? inner : require(name) }
    const ctx = vm.createContext(sandbox)
    vm.runInContext(section(source, 'function questionScope ()', '/* ---------------- 电脑操作权限'), ctx)
    const line = source.split('\n').find(s => s.includes("ipcMain.handle('assistant:reply-delivery'"))
    vm.runInContext(line, ctx)
    const registration = section(source, '    const questionReceipt = !silentReply', '    const speechCfg = companionCfg()')
    vm.runInContext('globalThis.finalize = (r,speechScope,channel,silentReply) => {\n' + registration + '\nreturn questionReceipt\n}', ctx)
    return ctx
  }
  host = makeHost()
  function preload(kind, sender = owner.webContents) {
    const exposed = {}, key = kind + ':' + sender.id
    const callbacks = new Map(); listeners.set(key, callbacks)
    const ipcRenderer = { invoke: (channel, ...args) => {
      if (channel === 'assistant:reply-delivery') { lastAck = ipc.get(channel)({ sender }, args[0]); ipcRecords.push({ atMs: clock - T0, senderId: sender.id, payload: structuredClone(args[0]), ack: structuredClone(lastAck) }); return Promise.resolve(lastAck) }
      if (channel === 'companion:speak') return Promise.resolve(c.id === 'text-overlay' ? { ok: false, reason: 'controlled-text-fallback' } : { ok: true, url: 'synthetic-audio.wav' })
      return Promise.resolve(null)
    }, send() {}, on: (name, callback) => { const list = callbacks.get(name) || []; list.push(callback); callbacks.set(name, list) }, removeListener() {} }
    vm.runInNewContext(read('src/preload/' + kind + '.js'), { require: name => { assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (n, value) => { exposed[n] = value } }, ipcRenderer } } })
    return { api: exposed.assistantAPI || exposed.aura, emit: (name, payload) => { for (const fn of callbacks.get(name) || []) fn({}, payload) } }
  }
  function makeView(kind) {
    const pre = preload(kind)
    const element = () => ({ textContent: '', hidden: false, isConnected: c.initial.nodeConnected !== false, classList: { add() {}, remove() {} },
      getBoundingClientRect: () => ({ width: c.initial.nodeVisible === false ? 0 : 300, height: 40 }), appendChild() {}, remove() {}, childNodes: [] })
    const bubble = element(), node = element(); node.childNodes = [element(), element()]
    const doc = { visibilityState: c.initial.windowVisible === false ? 'hidden' : 'visible', createElement: element, activeElement: null }
    const view = { pre, bubble, node, ctx: null }
    const $ = () => ({ hidden: true, scrollTop: 0, scrollHeight: 10, disabled: false })
    if (kind !== 'overlay') {
      const ctx = vm.createContext({ api: pre.api, A: pre.api, document: doc, requestAnimationFrame: fn => frames.push(fn), window: { replyDelivery: require('../src/shared/reply-delivery') },
        pendingAi: node, generating: true, setRunState() {}, refreshConsole() {}, setBusy() {}, trimChat() {}, renderTimeline() {}, roleName: () => 'synthetic', t: s => s,
        $, COSMETIC_TOOL: /^pet_/i, isCosmeticTool: () => false, typer: { finish: text => { node.childNodes[1].textContent = text }, reset() {} },
        aiTyper: { finish: text => { node.textContent = text }, text: '', reset() {} }, addMsg: (_who, text) => { const n = element(); n.textContent = text; n.childNodes = [element(), element()]; n.childNodes[1].textContent = text; return n } })
      const source = read('src/renderer/' + kind + '/app.js')
      vm.runInContext(section(source, 'function reportAssistantDisplayed (', kind === 'assistant' ? '\napi.onError' : '\n  A.onError'), ctx)
      view.ctx = ctx
    } else {
      const source = read('src/renderer/overlay/pet.js'), helper = require('../src/shared/assistant-speech-plan')
      const ctx = vm.createContext({ window: { aura: pre.api, replyDelivery: require('../src/shared/reply-delivery'), assistantSpeechPlan: helper },
        document: doc, requestAnimationFrame: fn => frames.push(fn), console, bubble, petHosted: true, readReply: c.initial.readReply, generating: true,
        isQuiet: () => false, clearTimeout() {}, setTimeout: () => 1, syncRoamHold() {}, reportPetDelivery() {}, statusClear() {}, statusSet() {}, TOOL_KIND: {},
        cleanForSpeech: vm.runInNewContext('(' + functionSource(source, 'cleanForSpeech') + ')', { window: { replyText: require('../src/shared/reply-text') } }), splitSpeechScript: require('../src/shared/speech-script').splitSpeechScript, playActions() {}, touchLang: 'zh', setTalking() {}, stopVoice() {},
        playVoice: (_url, _speed, _vol, _env, options) => new Promise(resolve => media.push({ options, resolve })) })
      const body = section(source, '  if (window.aura.onAssistantDelta) {', '  /* ---------------- S3：').replace('    let asstSeq = null', "    globalThis.questionUnitEvent = (ticket,text) => reportQuestion(ticket,'playback-started',text)\n    let asstSeq = null")
      vm.runInContext(`let assistantSpeechCancel = () => {}, readSeq = 0, speechRequestId = null, speechBatchCaptions = false
        let bubbleSeq = 0, voiceBubbleOwner = 0, bubbleTimer = null, holdBubble = false
        const speechCancelWaiters = new Set()
        ${functionSource(source, 'cancelSpeechPlayback')}
        function bubbleShow(text) { bubble.textContent = text; bubble.hidden = false; bubbleSeq++ }
        function bubbleKeep() {}
        ${functionSource(source, 'speakReplyText')}
        ${section(source, '  async function bubbleHoldVoice (', '\n  const show = () =>')}
        ${body}`, ctx)
      view.ctx = ctx
      pre.emit('assistant:delta', { seq: c.initial.seq, roleId: activeRole, workspace: activeWorkspace, generation: gen, reset: true, text: '' })
    }
    return view
  }
  view = makeView(c.initial.outlet === 'pet' ? 'overlay' : c.initial.outlet)
  const scope = () => ({ seq: c.initial.seq, roleId: activeRole, workspace: activeWorkspace, generation: gen, turnId: c.initial.turnId })
  const done = () => view.pre.emit('assistant:done', { ...scope(), content: c.initial.content, display: c.initial.display, silent: c.initial.terminal === 'silent', external: c.initial.external, questionReceipt: ticket, speechPlan: offeredPlan && ticket ? { version: 1, ...scope(), content: c.initial.content, questionReceipt: ticket } : null })
  function snapshot() { return walk(dir).map(file => ({ file: path.relative(dir, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)) })) }
  const initial = snapshot()
  if (trace) { for (const f of initial) { const dest = path.join(trace, 'initial', f.file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(dir, f.file), dest) } }
  function observe() {
    const status = inner.waitingStatus(), st = self.getState(activeWorkspace), clockControl = self.getState(clockControlWorkspace)
    const backups = fs.existsSync(path.dirname(file())) ? fs.readdirSync(path.dirname(file())).filter(n => n.startsWith('pending-says.json.pre-a3.')) : []
    return { activeWaiting: status.active.length, waitingConfirmedAtMs: status.active[0] ? status.active[0].at - T0 : null,
      nudgeProposals: nudges.length, unansweredCallbacks: unanswered.length, newSilenceExpressionCandidates: expression.length,
      silencePenaltyChanged: ['quiet', 'ignoreStreak', 'snubStreak', 'mood'].some(k => st[k] !== clockControl[k]), receiptAccepted: lastAck.accepted, receiptReason: lastAck.reason || null, rawBodyIdentityPreserved: !!ticket && ticket.contentHash === receipts.hash(c.initial.content),
      readFailureExplicit: !!status.readError, corruptOriginalBytesUnchanged: originalPending ? fs.readFileSync(file()).equals(originalPending) : null,
      originalPendingBytesRecoverable: originalPending ? backups.some(n => fs.readFileSync(path.join(path.dirname(file()), n)).equals(originalPending)) : null,
      oldLoaderActiveWaiting: null, awayIntentPreservesExistingAcceptedContract: awayAccepted, active: status.active, state: st, clockControlState: clockControl }
  }
  const results = []
  for (const event of c.events) {
    clock = T0 + event.atMs
    const args = event.args, op = event.op
    if (op === 'host.finalize-and-register') ticket = host.finalize({ content: c.initial.content, turnId: c.initial.turnId, delivery: { status: c.initial.terminal === 'failed' ? 'failed' : 'delivered', reason: 'text' } }, scope(), c.initial.channel, c.initial.terminal === 'silent')
    else if (op === 'renderer.final-text-mounted' || op === 'renderer.assistant-done') done()
    else if (op === 'renderer.repeat-same-receipt') await view.pre.api.replyDelivery({ ...ticket, phase: 'displayed' })
    else if (op.startsWith('ipc.')) {
      let data = { ...ticket, phase: 'displayed', ...args }
      if (data.workspace?.startsWith('<fresh-synthetic-root>')) data.workspace = data.workspace.replace('<fresh-synthetic-root>', dir).replaceAll('/', path.sep)
      const api = args.senderId ? preload(c.initial.outlet, { id: args.senderId, isDestroyed: () => false, getURL: () => owner.webContents.getURL() }).api : view.pre.api
      await api.replyDelivery(data)
    }
    else if (op === 'inner.sweep') inner.sweepSays(clock)
    else if (op === 'host.new-user-message') { replyEpoch++; host.replySendGeneration = replyEpoch; inner.noteUser(args.text) }
    else if (op === 'host.switch-scope' || op === 'host.switch-workspace-only') {
      if (args.roleId) activeRole = args.roleId
      if (args.generation) gen = args.generation
      activeWorkspace = args.workspace ? path.join(dir, 'assistant/workspaces/other') : workspaceFor(activeRole)
      inner.setContext(context()); host.roleGeneration = gen
    }
    else if (op === 'host.destroy-sender-window') owner.webContents.destroyed = true
    else if (op === 'host.emit-final-speech-plan') { offeredPlan = true; view.pre.emit('assistant:speech-plan', { version: 1, ...scope(), content: c.initial.content, questionReceipt: ticket }) }
    else if (op === 'audio.speech-requested') assert.ok(media.length > 0, 'Actual speakReplyText requested controlled media')
    else if (op === 'audio.question-unit-onplaying') {
      if (c.id === 'audio-before-done' || c.templateCase === 'audio-before-done') { assert.ok(media[0]); media[0].options.onStart() }
      else view.ctx.questionUnitEvent(ticket, c.initial.questionUnit.text)
    }
    else if (op === 'audio.nonquestion-unit-onplaying') view.ctx.questionUnitEvent(ticket, args.text)
    else if (op === 'audio.finished') media[0]?.resolve({ completed: true })
    else if (op === 'inner.load-from-new-process') inner.setContext(context())
    else if (op === 'host.restart-with-same-synthetic-storage') {
      const script = `global.Date=class extends Date{static now(){return ${clock}}};const inner=require(${JSON.stringify(path.join(root, 'src/main/companion/inner'))});inner.setContext(${JSON.stringify({ wsDir: activeWorkspace, roleId: activeRole, feedback: 'on' })});console.log(JSON.stringify(inner.waitingStatus()))`
      const r = spawnSync(process.execPath, ['-e', script], { cwd: root, env: process.env, windowsHide: true, encoding: 'utf8', timeout: 10000 }); assert.equal(r.status, 0, r.stderr)
      delete require.cache[require.resolve('../src/main/companion/inner')]; inner = require('../src/main/companion/inner'); inner.setContext(context()); host = makeHost()
    }
    else if (op === 'compatibility.old-loader-read-new-format') { /* evaluated below with the unchanged loader */ }
    else if (op === 'host.push-existing-external-reply-mirror') { done() }
    else if (op === 'host.proactive-ask-request') {
      const text = read('test/tts-display-receipt.test.js'), sandbox = { require, fs, path, vm, Date, __dirname, createAudit: require('../src/main/companion/expressionDelivery').create }
      vm.createContext(sandbox); vm.runInContext(functionSource(text, 'fixture') + '\nglobalThis.make=fixture', sandbox); pet = sandbox.make()
      const source = read('src/main/companion/index.js'), notes = [], ctx = vm.createContext({ inner, replyText: { plainText: s => s },
        activeExpressionGate: () => ({ ok: true }), sleepQuietNow: () => false, presenceClaims: { claimsReturn: () => false, clean: s => s }, outputContext: () => 'role-a', curRoleId: () => activeRole,
        cfg: () => ({}), expressionDelivery: { record() {} }, statBump() {}, noteSpoke() {}, chatterBody: async () => {}, remote: { noteSay() {} }, subtitleFor: async () => '', subtitleTarget: () => '', setTimeout: () => 1, log() {},
        require: name => name === '../petBridge' ? { invoke: async (_name, options) => { petRun = pet.say(options); return await petRun.pending }, subtitle() {} } : name === '../assistant/replyReceipt' ? receipts : name === '../assistant' ? { pushExternalReply() {} } : name === '../danmaku' ? { isOn: () => false } : null })
      vm.runInContext(functionSource(source, 'sayProactive') + '\nglobalThis.run=sayProactive', ctx)
      proactivePending = ctx.run(c.initial.content, { kind: 'nudge' })
    }
    else if (op === 'pet.valid-display-ack' || op === 'pet.duplicate-display-ack') { if (!petRun) console.error('proactive early result', await proactivePending); assert.ok(petRun); pet.ack(petRun.command, 'displayed'); await proactivePending }
    else if (op === 'host.submit-existing-away-intent') {
      const away = require('../src/main/companion/awayIntent'), source = read('src/main/companion/index.js')
      const ctx = vm.createContext({ inner, awayTurnLedger: away.turnLedger(), curRoleId: () => activeRole, log() {}, getRoleAway: () => ({ tryBegin: () => { awayAccepted = true; return { ok: true } } }), require: name => { assert.equal(name, './awayIntent'); return away } })
      vm.runInContext(section(source, 'function noteAssistantReply (', '\nfunction getChatter') + '\nglobalThis.run=noteAssistantReply', ctx)
      ctx.run(c.initial.content, { seq: c.initial.seq, marker: c.initial.marker })
    }
    else throw Error('Unbound planned operation ' + op)
    await tick(); while (frames.length) frames.shift()(); await tick()
    const result = observe()
    if (op === 'compatibility.old-loader-read-new-format') {
      const old = read('test/assistant-question-delivery.test.js') // frozen loader string below; no old product mutation
      const ctx = vm.createContext({ fs, path, Date, ctx: { wsDir: activeWorkspace }, pendingFile: () => file(), self: { selfDir: ws => path.join(ws, 'self') }, pendingSays: [], ASK_NUDGE_MAX: 2, sampleAskNudgeMs: () => 50000, savePending() {} })
      vm.runInContext(OLD_LOADER + '\nloadPending()', ctx); result.oldLoaderActiveWaiting = ctx.pendingSays.length
    }
    const row = { ...event, result }; row.recordHash = sha(row); results.push(row)
  }
  const byId = Object.fromEntries(results.map(r => [r.id, r]))
  const checks = c.checks.map(check => { const actual = byId[check.afterEvent]?.result[check.field]; return { ...check, actual, met: actual !== undefined && JSON.stringify(actual) === JSON.stringify(check.expected) } })
  const record = { id: c.id, root: dir, ipc: ipcRecords, initial, final: snapshot(), frozenInputHash: c.frozenInputHash, consumedEvents: results, checks, met: checks.every(x => x.met),
    boundary: 'Actual host registration/IPC, preload and renderer reporters with real inner; media/visibility/away execution are controlled fixtures. audio-nonquestion-first tests the actual renderer unit reporter callback, not segmentation of the current single-paragraph main-chat file.' }
  if (trace) { fs.mkdirSync(trace, { recursive: true }); fs.writeFileSync(path.join(trace, 'observations.json'), JSON.stringify(record, null, 2) + '\n') }
  if (process.env.NPC_A3_OBSERVATIONS) fs.appendFileSync(process.env.NPC_A3_OBSERVATIONS, JSON.stringify(record) + '\n')
  assert.equal(record.met, true, JSON.stringify(checks.filter(x => !x.met)))
  if (!trace) fs.rmSync(dir, { recursive: true, force: true })
}
const child = process.argv.indexOf('--npc-a3-case')
if (child >= 0) {
  scenario(ALL_CASES.find(c => c.id === process.argv[child + 1])).catch(error => { console.error(error.stack); process.exitCode = 1 })
} else {
  const test = require('node:test')
  for (const c of ALL_CASES) test((c.derivedFrom ? 'A3 repair ' : 'A3 frozen ') + c.id, () => {
    const r = spawnSync(process.execPath, [__filename, '--npc-a3-case', c.id], { cwd: root, env: process.env, windowsHide: true, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.status, 0, (r.stdout || '') + (r.stderr || ''))
  })
}
