"""A fail-closed P0 probe. The caller sees a review candidate, never an automatic post."""
import re


class NeedsReview(Exception):
    pass


def require(condition, why):
    if not condition:
        raise NeedsReview(why)


def candidate(sid, before, send, waited, after, prompt):
    require(send.get('status') == 'accepted', 'send not accepted')
    receipt = send.get('receipt', {})
    request = receipt.get('requestId')
    require(receipt.get('v') == 1 and receipt.get('kind') == 'chat' and
            receipt.get('orcaSessionId') == sid and receipt.get('chat', {}).get('sessionId') == sid and
            request and request == waited.get('requestId') and waited.get('orcaSessionId') == sid,
            'receipt mismatch')
    require((waited.get('status'), waited.get('turn'), waited.get('outcome')) ==
            ('done', 'own', 'success'), 'ambiguous completion')
    for read in [before, after]:
        require(read.get('orcaSessionId') == sid and read.get('kind') == read.get('source') == 'chat'
                and read.get('limited') is False and isinstance(read.get('entries'), list),
                'history missing or truncated')
    existing = before['entries']
    require(before.get('agent') and before['agent'] == after.get('agent') and
            after.get('state') == 'done' and after['entries'][:len(existing)] == existing, 'history changed')
    delta = after['entries'][len(existing):]
    require(len(delta) == 2 and delta[0] == dict(kind='message', role='user', text=prompt),
            'not one isolated turn')
    answer = delta[1]
    require(set(answer) == {'kind', 'role', 'text'} and answer.get('kind') == 'message' and
            answer.get('role') == 'assistant' and isinstance(answer.get('text'), str) and
            answer['text'].strip(), 'unsafe answer shape')
    return answer['text']


def run_fixture(runtime, prompt, session=None):
    require(re.fullmatch(r'lab-[0-9a-f]{16}', prompt), 'only synthetic inputs accepted')

    def call(*args):
        response = runtime.cli('agent', *args)
        require(response.get('_meta', {}).get('runtimeId') == runtime.runtime, 'runtime changed')
        return response['result']

    if session is None:
        launch = call('launch', '--agent', 'pi', '--surface', 'chat', '--worktree', 'path:/work/repo')
        outcome = launch.get('outcome', {})
        require(outcome.get('kind') == 'structured' and outcome.get('sessionId') and
                launch.get('receipt', {}).get('mode') == 'structured' and not launch.get('warning'),
                'terminal fallback or ambiguous launch')
        sid = outcome['sessionId']
    else:
        require(re.fullmatch(r'[a-f0-9-]{36}', session), 'bad session')
        sid = session
    target = 'orca_session_id:' + sid
    before = call('read', target, '--limit', '100')
    require(before.get('entries') == [] and before.get('orcaSessionId') == sid and
            before.get('source') == 'chat' and before.get('agent') == 'pi' and before.get('limited') is False, 'new chat not empty')
    sent = call('send', target, prompt)
    request = sent.get('receipt', {}).get('requestId')
    require(request and sent.get('status') == 'accepted', 'missing receipt, do not resend')
    replay = call('send', target, prompt, '--retry-request', request)
    require(replay.get('receipt') == sent['receipt'], 'replay did not confirm original receipt')
    waited = call('wait', request, '--timeout', '8')
    after = call('read', target, '--limit', '100')
    return candidate(sid, before, sent, waited, after, prompt)
