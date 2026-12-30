"""Send a single resolved BUILD comment to an explicit Gerrit revision."""

import re
import sys


def main(project, number, patchset, revision):
    # The message subcommand always posts to "current". Use the same
    # installation's client and configuration, with an explicit SHA.
    try:
        from gerrit_cli.client import GerritCommentsClient
        from gerrit_cli.mode import is_drafts_mode
    except ImportError:
        return "unsupported"

    if is_drafts_mode() or not re.fullmatch(r"[a-f0-9]{40,64}", revision):
        return "unsupported"
    client = GerritCommentsClient()
    if client.url.rstrip("/") != "https://review.whamcloud.com":
        return "unsupported"
    change = client.get_change_detail(int(number))
    if (change.get("_number") != int(number) or change.get("project") != project
            or change.get("status") != "NEW" or change.get("work_in_progress")
            or change.get("current_revision") != revision
            or change["revisions"][revision]["_number"] != int(patchset)):
        return "changed"
    client.post_review(change_number=int(number), revision_id=revision,
                       message="BUILD", unresolved=False, thread=True)
    return "sent"


if __name__ == "__main__":
    print(main(*sys.argv[1:]))
