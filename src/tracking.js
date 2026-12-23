(function (win, doc, loc) {
	var init = true;
	var visitID = null;
	var MAX_VISIT_RETRIES = 3;
	var FIRST_RETRY_DELAY_MS = 5000;
	// Support both CDN hostnames (Ghostboard + Growblog rebrand)
	var scriptEl = doc.querySelector(
		'[src*="t.ghostboard.io"], [src*="t.growblog.io"]'
	);
	var scriptSrc =
		(scriptEl && (scriptEl.getAttribute('src') || scriptEl.src)) || '';
	var useGhostboard = scriptSrc.indexOf('t.ghostboard.io') !== -1;
	var API = useGhostboard
		? 'https://api.ghostboard.io/'
		: 'https://api.growblog.io/';
	var BLOG_ID = scriptEl && scriptEl.getAttribute('data-gbid');
	if (!BLOG_ID) {
		console.warn(
			'👉 Please check your Growblog tracking code, it looks invalid. More info: https://blog.growblog.io/how-to-set-up-growblog/'
		);
		return false;
	}

	function addEvent(element, event, fn) {
		if (element.addEventListener) {
			element.addEventListener(event, fn, false);
		} else if (element.attachEvent) {
			element.attachEvent('on' + event, fn);
		} else {
			element['on' + event] = fn;
		}
	}

	function getAjax() {
		try {
			return new XMLHttpRequest();
		} catch (e) {}
		try {
			return new ActiveXObject('Microsoft.XMLHTTP');
		} catch (e) {}
		try {
			return new ActiveXObject('Msxml2.XMLHTTP.6.0');
		} catch (e) {}
		try {
			return new ActiveXObject('Msxml2.XMLHTTP.3.0');
		} catch (e) {}
		try {
			return new ActiveXObject('Msxml2.XMLHTTP');
		} catch (e) {}
		sendImg(API + 'noscript/' + BLOG_ID + '/pixel.gif');
		return false;
	}

	function sendImg(url) { new Image().src = url; }

	var maxScrollPercent = 0;
	function getScrollPercent() {
		var scrollTop = win.scrollY || doc.documentElement.scrollTop;
		var docHeight = doc.documentElement.scrollHeight - win.innerHeight;
		if (docHeight > 0) {
			maxScrollPercent = Math.max(maxScrollPercent, Math.round((scrollTop / docHeight) * 100));
		}
	}

	function sendBeaconHeartbeat(id, t, e, sp) {
		var url = API + 'v3/views/' + id + '/heartbeat';
		var data = JSON.stringify({
			A: t,
			B: e,
			D: sp
		});
		
		var sent = false;
		if (navigator.sendBeacon) {
			try {
				sent = navigator.sendBeacon(url, data);
			} catch (err) {}
		}
		
		if (!sent) {
			// Fallback to GET with image
			sendImg(API + 'views/' + id + '/heartbeat?t=' + t + '&e=' + encodeURIComponent(e) + '&sp=' + sp);
		}
	}

	function sendHeartbeat(id, t, e, isExit) {
		if (isExit) {
			sendBeaconHeartbeat(id, t, e, maxScrollPercent);
		} else {
			sendImg(API + 'views/' + id + '/heartbeat?t=' + t + '&e=' + encodeURIComponent(e) + '&sp=' + maxScrollPercent);
		}
	}

	function sendClick(data) {
		var path = API + 'v2/clicks/'+ BLOG_ID + '?';
		for (var i = 0, total = data.length; i < total; i++) {
			path += (i === 0 ? '' : '&') + data[i][0] + '=' + encodeURIComponent(data[i][1]);
		}
		sendSurvivingNavigation(path);
	}

	// The browser cancels a pending image when the click leaves the page, but
	// not a keepalive request. A rejection is ignored: leaving the page also
	// rejects, with the request already sent, and repeating it counts two clicks.
	function sendSurvivingNavigation(url) {
		try {
			if ('keepalive' in win.Request.prototype) {
				win.fetch(url, { keepalive: true, mode: 'no-cors', credentials: 'include' }).catch(function () {});
				return;
			}
		} catch (e) {}
		sendImg(url);
	}

	function getReferrer() {
		try { return win.top.document.referrer; } catch (e) {
			try { return win.parent.document.referrer; } catch (e2) { return doc.referrer; }
		}
	}

	function getIsMobileDevice() {
		try {
			return /Mobile|Tablet|iP(hone|od|ad)|Android|BlackBerry|IEMobile|Kindle/i.test(win.navigator.userAgent);
		} catch (e) {
			return false;
		}
	}
	var isMobile = getIsMobileDevice();

	function runGB() {
		try {
			if (!init) {
				return false;
			}
			init = false;
			var visitTime = 0;
			var rssPath = doc.querySelector("link[type='application/rss+xml']");
			var baseUrl = doc.querySelector("head base");
			var anyBase = rssPath || baseUrl;
			var rootURL = anyBase ? anyBase.href : '';
			var shortcut = doc.querySelector("link[rel='shortcut icon']");
			var icon = doc.querySelector("link[rel='icon']");
			var anyIcon = shortcut || icon;
			var favicon = anyIcon ? anyIcon.href : '';
			var locationData = loc || win.location || doc.location;
			var ghostAPIEnable = typeof ghost !== 'undefined' && ghost && ghost.url && ghost.url.api();
			if (ghostAPIEnable) {
				var ghostAPI = ghost.url.api();
				rootURL = ghostAPI.substring(0, ghostAPI.indexOf('/ghost/') + 1);
				if (rootURL.indexOf('//') === 0) {
					rootURL = locationData.protocol + rootURL;
				}
			} else {
				var hasRss = rootURL && rootURL.indexOf('/rss/') !== -1;
				if (hasRss) {
					rootURL = rootURL.substring(0, rootURL.length - 4);
				} else if (!rootURL) {
					rootURL = locationData.origin + '/';
				}
			}
			var visitData = {
				A: rootURL,
				C: navigator.language || navigator.userLanguage,
				F: locationData.origin,
				I: favicon,
				U: locationData.href || doc.url,
				V: 5,
			};
			var referrer = getReferrer();
			if (referrer) {
				visitData.D = referrer;
			}
			var metaGenerator = doc.head.querySelector('[name=generator]');
			if (metaGenerator && metaGenerator.content) {
				visitData.E = metaGenerator.content;
			}
			// Start of the current active (visible and focused) span; null while away.
			var activeSince = null;
			var lastHeartbeat = null;
			// False while a visit is being saved, and for good once the API has
			// answered: only a visit that may not have arrived is sent again.
			var canSaveVisit = true;
			var visitRetries = 0;
			var retryAt = 0;
			var allowRetryLater = function () {
				if (visitRetries >= MAX_VISIT_RETRIES) {
					return;
				}
				retryAt = new Date().getTime() + FIRST_RETRY_DELAY_MS * Math.pow(3, visitRetries);
				visitRetries++;
				canSaveVisit = true;
			};
			var newVisit = function (e) {
				if (!canSaveVisit || new Date().getTime() < retryAt) {
					return false;
				}
				canSaveVisit = false;
				maxScrollPercent = 0;
				visitData.G = e;
				visitTime = 0;
				var xhr = getAjax();
				// Without ajax the noscript pixel has already counted the visit.
				if (!xhr) return false;
				xhr.open('POST', API + 'v3/views/' + BLOG_ID, true);
				xhr.setRequestHeader('Content-Type', 'application/json; charset=utf-8');
				xhr.onreadystatechange = function () {
					if (xhr.readyState !== XMLHttpRequest.DONE) {
						return;
					}
					// 0 is a network error. A 4xx would be rejected again.
					if (xhr.status === 0 || xhr.status >= 500) {
						allowRetryLater();
						return;
					}
					if (xhr.status === 200) {
						try {
							var response = JSON.parse(xhr.responseText);
							visitID = response.id;
							if (response.tc) {
								listenToClicks();
							}
						} catch (err) {}
					}
				};
				xhr.send(JSON.stringify(visitData));
			};
			var heartbeat = function (event, isExit) {
				var now = new Date().getTime();
				var onlyOnce = !lastHeartbeat || (lastHeartbeat && now - lastHeartbeat >= 1000);
				var proceed = visitID && (onlyOnce || isExit);
				if (proceed) {
					lastHeartbeat = now;
					sendHeartbeat(visitID, visitTime, event, isExit);
				}
			};
			// Several exit events fire for one departure (blur, hidden, pagehide):
			// only the first one closes the active span, so time away is never counted.
			var closeActiveSpan = function () {
				if (activeSince === null) {
					return;
				}
				var spentTime = new Date().getTime() - activeSince;
				if (spentTime > 0) {
					visitTime += Math.floor(spentTime / 1000);
				}
				activeSince = null;
			};
			var handleEnter = function (e) {
				if (activeSince === null) {
					activeSince = new Date().getTime();
				}
				if (!visitID) {
					newVisit(e);
				}
			};
			var handleExit = function (e) {
				closeActiveSpan();
				heartbeat(e, true);
			};
			addEvent(doc, 'visibilitychange', function () {
				if (doc.visibilityState === 'hidden') {
					handleExit('visibilityState:hidden');
				}
				if (doc.visibilityState === 'visible') {
					handleEnter('visibilityState:visible');
				}
			});
			['focus', 'focusin', 'pageshow'].forEach(ev => addEvent(win, ev, () => handleEnter(ev)));
			['blur', 'focusout', 'pagehide'].forEach(ev => addEvent(win, ev, () => handleExit(ev)));

			var isActive = (typeof doc.hasFocus === 'function' && doc.hasFocus()) || doc.visibilityState === 'visible';
			if (isActive) {
				handleEnter('document-focus');
			}
		} catch (e) {}
	}

	var listeningToClicks = false;
	// One delegated listener: a click inside a link counts once, for that link,
	// even when the click lands on a child such as <strong> or <img>.
	function listenToClicks() {
		if (listeningToClicks) {
			return;
		}
		listeningToClicks = true;
		addEvent(doc, 'click', onDocumentClick);
	}

	function closestLink(node) {
		while (node && node !== doc) {
			if (node.tagName === 'A') {
				return node;
			}
			node = node.parentNode;
		}
		return null;
	}

	function clickParams(target) {
		var link = closestLink(target);
		var isImage = target.tagName === 'IMG';
		var element = link || (isImage ? target : null);
		if (!element) {
			return null;
		}
		var text = element.innerText || element.title;
		var image = isImage ? target.currentSrc || target.src : '';
		if (!text && !image) {
			return null;
		}
		var params = [];
		if (link && link.href) {
			params.push(['l', link.href]);
		}
		if (text) {
			params.push(['a', text]);
		} else {
			params.push(['i', image]);
		}
		return params;
	}

	function onDocumentClick(e) {
		var target = e && (e.target || e.srcElement);
		var params = target && clickParams(target);
		if (params) {
			sendClick(params);
		}
	}

	addEvent(doc, 'DOMContentLoaded', runGB);
	addEvent(win, 'load', runGB);
	addEvent(win, 'scroll', getScrollPercent);
	doc && doc.readyState === 'complete' && runGB();
})(window, document, location);
