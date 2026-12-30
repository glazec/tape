import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastmcp import Client

import main


MEETING_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


class ReadToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_tools_are_listed_and_use_signed_backend_with_bounded_arguments(self):
        with (
            patch.object(main, "APP_BASE_URL", "https://tape.example.com"),
            patch.object(main, "_post_tape_backend", AsyncMock(return_value={"ok": True})) as post,
            patch.object(main, "_record_current_mcp_onboarding_use", AsyncMock()),
        ):
            async with Client(main.mcp) as client:
                tools = {tool.name: tool for tool in await client.list_tools()}
                for name in ("get_meeting_transcript", "get_meeting_followup", "search_people", "get_person_profile"):
                    self.assertTrue(tools[name].annotations.readOnlyHint)

                await client.call_tool("get_meeting_transcript", {
                    "meeting_id": f"https://tape.example.com/meetings/{MEETING_ID}?t=30",
                    "limit": 500,
                    "offset": 50,
                })
                post.assert_awaited_with("api/mcp/read", {
                    "operation": "transcript", "meetingId": MEETING_ID, "limit": 100, "offset": 50,
                })

                await client.call_tool("get_meeting_followup", {"meeting_id": MEETING_ID})
                post.assert_awaited_with("api/mcp/read", {"operation": "followup", "meetingId": MEETING_ID})

                await client.call_tool("search_people", {"query": " Priya "})
                post.assert_awaited_with("api/mcp/read", {"operation": "search_people", "query": "Priya", "limit": 10})

                await client.call_tool("get_person_profile", {"person_id": MEETING_ID})
                post.assert_awaited_with("api/mcp/read", {"operation": "person_profile", "personId": MEETING_ID})

    async def test_other_hosts_are_rejected_before_contacting_backend(self):
        with (
            patch.object(main, "APP_BASE_URL", "https://tape.example.com"),
            patch.object(main, "_post_tape_backend", AsyncMock()) as post,
        ):
            with self.assertRaisesRegex(ValueError, "Tape meeting link"):
                await main.get_meeting_transcript(f"https://elsewhere.example.com/meetings/{MEETING_ID}")
            post.assert_not_awaited()


class MeetingAppTests(unittest.IsolatedAsyncioTestCase):
    async def test_app_metadata_and_citations_are_loaded_from_authorized_reads(self):
        segment = "11111111-1111-4111-8111-111111111111"
        citation = {"meeting_id": MEETING_ID, "segment_ids": [segment]}
        payload = {"meeting": {"id": MEETING_ID, "title": "IC"}, "segments": [
            {"id": segment, "text": "Wait", "start_ms": 42000, "speaker": "Alex", "internal": "omit"},
        ]}
        with (
            patch.object(main, "APP_BASE_URL", "https://tape.example.com"),
            patch.object(main, "_tape_user_for_current_user", AsyncMock(return_value="caller")) as identity,
            patch.object(main, "_post_tape_backend_sync", Mock(return_value=payload)) as post,
            patch.object(main, "_record_current_mcp_onboarding_use", AsyncMock()),
        ):
            async with Client(main.mcp) as client:
                tools = {tool.name: tool for tool in await client.list_tools()}
                for name in ("get_meeting_followup", "present_meeting_answer"):
                    self.assertEqual(tools[name].meta["ui"]["resourceUri"], main.MEETING_APP)
                    self.assertTrue(tools[name].annotations.readOnlyHint)
                resource = (await client.read_resource(main.MEETING_APP))[0]
                self.assertEqual(resource.mimeType, "text/html;profile=mcp-app")
                self.assertIn("开始研究", resource.text)
                args = {"answer": "Wait [1]", "citations": [citation]}
                result = await client.call_tool("present_meeting_answer", args)
                post.assert_called_once_with("api/mcp/read", "caller", {
                    "operation": "transcript", "meetingId": MEETING_ID,
                    "segmentIds": [segment], "limit": 1, "offset": 0,
                })
                self.assertEqual(result.structured_content["citations"][0], {
                    "meeting": payload["meeting"], "web_url": f"https://tape.example.com/meetings/{MEETING_ID}",
                    "evidence": [{"segmentId": segment, "quote": "Wait", "speaker": "Alex", "startMs": 42000}],
                })
                self.assertIn("Wait", result.content[0].text)
                matches = await client.call_tool("present_meeting_answer", {"citations": [citation]})
                self.assertEqual(matches.structured_content["answer"], "")
                self.assertEqual(matches.structured_content["citations"], result.structured_content["citations"])
                identity.reset_mock()
                other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
                post.side_effect = lambda path, user, body: {**payload, "meeting": {"id": body["meetingId"]}}
                multiple = await client.call_tool("present_meeting_answer", {
                    "answer": "Compare [1] and [2]", "citations": [citation, citation | {"meeting_id": other}],
                })
                self.assertEqual([c["meeting"]["id"] for c in multiple.structured_content["citations"]], [MEETING_ID, other])
                identity.assert_awaited_once()
                post.side_effect = None
                post.return_value = {"meeting": payload["meeting"], "segments": []}
                stale = await client.call_tool("present_meeting_answer", args, raise_on_error=False)
                self.assertTrue(stale.is_error)
                post.reset_mock()
                for invalid in ({"answer": "Wait [2]"}, {"citations": [citation, citation]}, {"citations": []}):
                    response = await client.call_tool("present_meeting_answer", args | invalid, raise_on_error=False)
                    self.assertTrue(response.is_error)
                post.assert_not_called()
