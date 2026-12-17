import unittest
from unittest.mock import patch

from run_bot import active_stores, get_bot_store, handle_start_message


class BotStoreTests(unittest.TestCase):
    def test_store_lookup_sends_identifier_to_server_side_resolver(self):
        response = patch("run_bot.requests.post").start()
        self.addCleanup(patch.stopall)
        response.return_value.json.return_value = {
            "store_identifier": "initial",
            "is_initial": True,
        }

        store = get_bot_store("initial")

        self.assertEqual(store["is_initial"], True)
        self.assertIn("/rpc/bot_store_info", response.call_args.args[0])
        self.assertEqual(
            response.call_args.kwargs["json"],
            {"p_store_identifier": "initial"},
        )

    def test_invalid_store_identifier_is_not_sent_to_database(self):
        with patch("run_bot.requests.post") as post:
            self.assertIsNone(get_bot_store("not a store"))
        post.assert_not_called()

    def test_start_with_initial_store_identifier_keeps_legacy_storefront(self):
        message = {"text": "/start initial", "chat": {"id": 100}}
        with (
            patch(
                "run_bot.get_bot_store",
                return_value={
                    "store_identifier": "initial",
                    "is_initial": True,
                },
            ) as lookup,
            patch("run_bot.send_message") as send,
        ):
            self.assertTrue(handle_start_message(message))

        lookup.assert_called_once_with("initial")
        self.assertEqual(send.call_args.args[0], 100)
        self.assertIn("خوش آمدید", send.call_args.args[1])
        self.assertIsNotNone(send.call_args.args[2])

    def test_start_for_registered_other_workspace_activates_store(self):
        message = {
            "text": "/start florist-shop",
            "chat": {"id": 100},
            "from": {"id": 100},
        }
        with (
            patch(
                "run_bot.get_bot_store",
                return_value={
                    "store_identifier": "florist-shop",
                    "is_initial": False,
                },
            ),
            patch("run_bot.send_message") as send,
        ):
            self.assertTrue(handle_start_message(message))

        self.assertIn("خوش آمدید", send.call_args.args[1])
        self.assertEqual(active_stores["100"], "florist-shop")
        self.assertIsNotNone(send.call_args.args[2])

    def test_start_without_payload_preserves_existing_behavior(self):
        with (
            patch("run_bot.get_bot_store") as lookup,
            patch("run_bot.send_message") as send,
        ):
            self.assertTrue(
                handle_start_message(
                    {"text": "/start", "chat": {"id": 100}},
                )
            )

        lookup.assert_not_called()
        self.assertIn("خوش آمدید", send.call_args.args[1])


if __name__ == "__main__":
    unittest.main()
