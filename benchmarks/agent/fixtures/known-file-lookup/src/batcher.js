export function schedule(queue, send, reportSize) {
	function drainQueue() {
		send(queue.splice(0));
	}
	setTimeout(() => reportSize(queue.length), 240);
	setTimeout(drainQueue, 24);
}
