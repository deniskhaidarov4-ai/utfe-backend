// firebaseProject.js — which Firebase project does this build talk to?
//
// Both configs are public by design: a Firebase web config identifies a project,
// it does not authorise anything. Authorisation lives entirely in the Firestore
// rules (firestore.rules / firestore.dev.rules) and in Authentication's
// authorised-domain list.
//
// Selection is by hostname, and it is deliberately asymmetric:
//   production host  -> prod project   (the only path real users ever take)
//   anything else    -> dev project
//
// So a second Space or localhost can exercise real logins, real rules and real
// sharing without any possibility of touching production data.

import { isProductionHost } from './backendHost.js';

export const PROJECTS = {
    prod: {
        apiKey: "AIzaSyAU-yVukYVcHxFEqW_QDYKta_pAQ514J-k",
        authDomain: "ufa-transit-estimator.firebaseapp.com",
        projectId: "ufa-transit-estimator",
        storageBucket: "ufa-transit-estimator.firebasestorage.app",
        messagingSenderId: "927384310047",
        appId: "1:927384310047:web:ed259e7a8d86787194e02a"
    },
    dev: {
        apiKey: "AIzaSyA8Z5pf1rR0XY-6khQiM2X5FTGfYD6wSVQ",
        authDomain: "ufa-transit-estimator-dev.firebaseapp.com",
        projectId: "ufa-transit-estimator-dev",
        storageBucket: "ufa-transit-estimator-dev.firebasestorage.app",
        messagingSenderId: "589467444902",
        appId: "1:589467444902:web:5efad9d49ab0586db17667"
    }
};

export function selectedProjectName(hostname = location.hostname) {
    // Production wins first, unconditionally — same rule as the backend selector.
    return isProductionHost(hostname) ? 'prod' : 'dev';
}

export function selectedFirebaseConfig(hostname = location.hostname) {
    return PROJECTS[selectedProjectName(hostname)];
}
