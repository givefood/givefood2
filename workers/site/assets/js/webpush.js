// Browser push notifications for one food bank's shopping list: the
// "Browser" tab of the subscribe box on a food bank's page
// (wfbn/foodbank/includes/subscribe.njk, which calls initWebPush).
//
// Subscribing: ask permission, register the service worker (/sw.js, which
// shows the notifications), subscribe with the VAPID public key from
// /needs/webpush/config/, then POST the subscription to
// /needs/webpush/subscribe/<slug>/. The site keeps one subscription per
// browser and food bank.
//
// The browser can't ask the server which food banks it follows, so that
// list lives in localStorage (gf_webpush_foodbanks), with the push endpoint
// (gf_webpush_endpoint) needed to unsubscribe. The button reads
// "Disable notifications" when this food bank is in the list.

// Sets up the subscribe/unsubscribe button for one food bank.
export function initWebPush(foodbankSlug, configUrl) {
    const subscribeBtn = document.getElementById('webpush-subscribe-btn');
    const statusDiv = document.getElementById('webpush-status');
    
    if (!subscribeBtn || !statusDiv) {
        return;
    }
    
    // Say plainly why it can't work here rather than fail on click.
    if (!('Notification' in window)) {
        statusDiv.innerHTML = 'Your browser does not support notifications';
        subscribeBtn.style.display = 'none';
        return;
    }
    
    if (!('serviceWorker' in navigator)) {
        statusDiv.innerHTML = 'Your browser does not support service workers required for notifications';
        subscribeBtn.style.display = 'none';
        return;
    }
    
    if (!('PushManager' in window)) {
        statusDiv.innerHTML = 'Your browser does not support push notifications';
        subscribeBtn.style.display = 'none';
        return;
    }
    
    updateButtonState(subscribeBtn, statusDiv, foodbankSlug);
    
    subscribeBtn.addEventListener('click', function() {
        subscribeBtn.disabled = true;
        subscribeBtn.classList.add('is-loading');
        statusDiv.innerHTML = '';
        
        var subscribedFoodbanks = JSON.parse(localStorage.getItem('gf_webpush_foodbanks') || '[]');
        var isSubscribed = subscribedFoodbanks.indexOf(foodbankSlug) !== -1;
        
        // The config (VAPID public key) is fetched on click, not on load,
        // so a page view that never subscribes costs nothing.
        fetch(configUrl)
            .then(function(response) {
                return response.json();
            })
            .then(function(config) {
                if (isSubscribed) {
                    return unsubscribeFromNotifications(foodbankSlug, subscribeBtn, statusDiv);
                } else {
                    return subscribeToNotifications(foodbankSlug, config, subscribeBtn, statusDiv);
                }
            })
            .catch(function(error) {
                console.error('Error with notifications:', error);
                statusDiv.innerHTML = 'Failed. Please try again.';
                subscribeBtn.disabled = false;
                subscribeBtn.classList.remove('is-loading');
            });
    });
}

// Shows the button's starting state: subscribed, blocked or neither.
function updateButtonState(subscribeBtn, statusDiv, foodbankSlug) {
    if (Notification.permission === 'granted') {
        var subscribedFoodbanks = JSON.parse(localStorage.getItem('gf_webpush_foodbanks') || '[]');
        if (subscribedFoodbanks.indexOf(foodbankSlug) !== -1) {
            subscribeBtn.textContent = 'Disable notifications';
            subscribeBtn.disabled = false;
            subscribeBtn.classList.remove('is-light', 'is-link');
            subscribeBtn.classList.add('is-success');
        }
    } else if (Notification.permission === 'denied') {
        statusDiv.innerHTML = 'Notifications are blocked. Please enable them in your browser settings.';
        subscribeBtn.style.display = 'none';
    }
}

// The VAPID key comes as URL-safe base64; PushManager.subscribe wants bytes.
function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - base64String.length % 4) % 4);
    var base64 = (base64String + padding)
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    
    var rawData = window.atob(base64);
    var outputArray = new Uint8Array(rawData.length);
    
    for (var i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

function subscribeToNotifications(foodbankSlug, config, subscribeBtn, statusDiv) {
    return Notification.requestPermission().then(function(permission) {
        if (permission !== 'granted') {
            statusDiv.innerHTML = 'Notification permission was not granted.';
            subscribeBtn.disabled = false;
            subscribeBtn.classList.remove('is-loading');
            return;
        }
        
        return navigator.serviceWorker.register('/sw.js', { scope: '/' })
            .then(function(registration) {
                return navigator.serviceWorker.ready;
            })
            .then(function(registration) {
                var applicationServerKey = urlBase64ToUint8Array(config.vapidPublicKey);
                
                return registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: applicationServerKey
                });
            })
            .then(function(subscription) {
                var subscriptionJson = subscription.toJSON();
                var endpoint = subscriptionJson.endpoint;
                var p256dh = subscriptionJson.keys.p256dh;
                var auth = subscriptionJson.keys.auth;
                
                localStorage.setItem('gf_webpush_endpoint', endpoint);
                
                return fetch('/needs/webpush/subscribe/' + foodbankSlug + '/', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        endpoint: endpoint,
                        p256dh: p256dh,
                        auth: auth,
                        browser: navigator.userAgent
                    })
                }).then(function(response) {
                    if (!response.ok) {
                        throw new Error('Server subscription failed');
                    }
                    return response.json();
                });
            })
            .then(function(result) {
                var subscribedFoodbanks = JSON.parse(localStorage.getItem('gf_webpush_foodbanks') || '[]');
                if (subscribedFoodbanks.indexOf(foodbankSlug) === -1) {
                    subscribedFoodbanks.push(foodbankSlug);
                    localStorage.setItem('gf_webpush_foodbanks', JSON.stringify(subscribedFoodbanks));
                }
                
                statusDiv.innerHTML = 'Successfully subscribed to notifications';
                subscribeBtn.textContent = 'Disable notifications';
                subscribeBtn.disabled = false;
                subscribeBtn.classList.remove('is-loading', 'is-light', 'is-link');
                subscribeBtn.classList.add('is-success');
                // A Google Ads conversion (ads-conversions.js).
                if (typeof window.gfConversion === 'function') {
                    window.gfConversion('signup');
                }
            })
            .catch(function(error) {
                console.error('Subscription error:', error);
                statusDiv.innerHTML = 'Failed to subscribe: ' + error.message;
                subscribeBtn.disabled = false;
                subscribeBtn.classList.remove('is-loading');
            });
    });
}

// Unsubscribes this browser from one food bank: ends the browser's push
// subscription, then tells the server to drop it for this food bank. The
// browser has one push subscription whichever food banks it follows, so
// ending it also stops pushes for any others it follows.
function unsubscribeFromNotifications(foodbankSlug, subscribeBtn, statusDiv) {
    var endpoint = localStorage.getItem('gf_webpush_endpoint');
    
    return navigator.serviceWorker.ready
        .then(function(registration) {
            return registration.pushManager.getSubscription();
        })
        .then(function(subscription) {
            if (subscription) {
                return subscription.unsubscribe().then(function() {
                    return subscription.endpoint;
                });
            }
            return endpoint;
        })
        .then(function(endpointToRemove) {
            if (!endpointToRemove) {
                throw new Error('No subscription found');
            }
            
            return fetch('/needs/webpush/unsubscribe/' + foodbankSlug + '/', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    endpoint: endpointToRemove
                })
            });
        })
        .then(function(response) {
            if (!response.ok) {
                throw new Error('Server unsubscription failed');
            }
            return response.json();
        })
        .then(function(result) {
            removeFromLocalStorage(foodbankSlug);
            localStorage.removeItem('gf_webpush_endpoint');
            
            statusDiv.innerHTML = 'Successfully unsubscribed from notifications';
            resetButtonToSubscribe(subscribeBtn, statusDiv);
        })
        // Even if the server call fails, stop showing it as subscribed: a
        // stale subscription only means a notification they'll ignore.
        .catch(function(error) {
            console.error('Unsubscription error:', error);
            removeFromLocalStorage(foodbankSlug);
            statusDiv.innerHTML = 'Unsubscribed from notifications';
            resetButtonToSubscribe(subscribeBtn, statusDiv);
        });
}

function removeFromLocalStorage(foodbankSlug) {
    var subscribedFoodbanks = JSON.parse(localStorage.getItem('gf_webpush_foodbanks') || '[]');
    var index = subscribedFoodbanks.indexOf(foodbankSlug);
    if (index !== -1) {
        subscribedFoodbanks.splice(index, 1);
        localStorage.setItem('gf_webpush_foodbanks', JSON.stringify(subscribedFoodbanks));
    }
}

function resetButtonToSubscribe(subscribeBtn, statusDiv) {
    subscribeBtn.textContent = 'Get browser notifications';
    subscribeBtn.disabled = false;
    subscribeBtn.classList.remove('is-loading', 'is-success');
    subscribeBtn.classList.add('is-light', 'is-link');
}
