angular
   .module('app')
   .controller('npkMainCtrl', ['$timeout', '$scope', '$routeParams', '$location', '$window', 'cognito', 'npkDB', function($timeout, $scope, $routeParams, $location, $window, cognitoSvc, npkDB) {
      console.log("NPKMCtrl v0.0.1 loaded");

      /*
      $scope.cload_modal = new Custombox.modal({
         content: {
            effect: 'fadein',
            target: '#cload_modal'
         }
      });
      */

      $scope.npkDB = npkDB;

      $scope.updateSidebar = function() {
        $(".sidebar-menu a").removeClass("active").parent().removeClass("active");
        for (var i = window.location, o = $(".sidebar-menu a").filter(function() {
          return this.href == i;
          }).addClass("active").parent().addClass("active"); ;) {
          if (!o.is("li")) break;
          o = o.parent().addClass("in").parent().addClass("active");
        }
      };

      $scope.typeOf = function(what) {
        console.log(what);
        return typeof what;
      };

      $scope.settings = { self: {}, admin: {} };
      $scope.getSettings = function() {

        Promise.all([
          $scope.npkDB.select('admin:setting:', 'Settings'),
          $scope.npkDB.select('self:setting:', 'Settings')
        ]).then((data) => {

          var result = { admin: {}, self: {} };

          Object.keys(data).forEach(function(i) {
            Object.keys(data[i]).forEach(function(e) {
              var key = e.split(":");
              result[key[0]][key[2]] = data[i][e].value;
            });
          });

          $scope.settings = result;

          /*$scope.settings.admin.favoriteHashTypes = $scope.settings.admin.favoriteHashTypes || [];
          $scope.settings.self.favoriteHashTypes = $scope.settings.self.favoriteHashTypes || [];
          $scope.settings.favoriteHashTypes = [].concat($scope.settings.self.favoriteHashTypes).concat($scope.settings.admin.favoriteHashTypes);*/

          // console.log(pricingSvc.hashTypes.$dirty);

          $scope.$evalAsync();

          console.log("Settings loaded.");

        }, (e) => {
          throw Error(e);
        });
      };

      $scope.$location = $location;
      $scope.notifications = [];

      $scope.dateTime = Math.round(Date.now() / 1000);

      $scope.clearUnreadNotifications = function() {
        $scope.settings.notificationsRead = Math.round(Date.now() / 1000);
        $scope.npkDB.putSetting('self:setting:notificationsRead', $scope.settings.notificationsRead);

        $scope.notifications = [];
      }

      $scope.newerThanRead = function () {
        return function(item) {
          return item.datetime > ($scope.settings.self.notificationsRead || 0);
        }
      }

      $.ajax("https://npkproject.io/news.json").done((data) => {
        $scope.notifications = data;
      });

      /*
      window.isLoggedOn = function() {
        return cognitoSvc.isLoggedOn();
      };
      */

      window.$$scope = $scope;

      $scope.handleLogin = function() {
          
          $scope.npkDB.init();

          $scope.user = {}

          switch (localStorage.getItem("authType")) {
            case "Cognito":
              $scope.user = {
                email: $scope.cognitoSvc.cognitoUserSession.idToken.payload.email,
                sub: AWS.config.credentials.identityId
              }

            break;

            case "SAML":
              var idToken = JSON.parse(atob(localStorage.getItem("idToken").split('.')[1]))

              $scope.user = {
                email: idToken.identities[0].userId,
                sub: AWS.config.credentials.identityId
              }

            break;
          }

          $scope.gravatar = md5($scope.user.email);
      };

      // TRACK ROUTE CHANGES

      $scope.$on('$routeChangeSuccess', function() {
        $scope.location = $location.url();
        $scope.checkLocation();
        $('i.why').tooltip();
        $scope.updateSidebar();
      });

      $scope.showNav = false;
      $scope.checkLocation = function() {
        var hiddenNavPagePatterns = [
          /^\/$/,
          /^\/forgot/,
          /^\/pwreset-confirm/,
          /^\/logout/,
        ];

        $scope.showNav = true;
        hiddenNavPagePatterns.forEach(function(e) {
          if (e.test($location.url())) {
            $scope.showNav = false;
            return false;
          }
        });

        return $scope.showNav;
      };
      // END TRACK ROUTE CHANGES



      // DETERMINE IF READY, NOTIFY CHILDREN
      $scope.ready = false;
      $scope.cognitoSvc = cognitoSvc;

      $scope.cognitoSvc.onReady.then((data) => {
        $scope.ready = true;
        $scope.startApp();
      }, (e) => {
        console.log("User is not authenticated - unable to start app.");
      });

      $scope.appStarted = false;
      $scope.startApp = function() {
         if ($scope.appStarted == true) {
            // console.log("Cannot start app: already started.");
         } else {

            $scope.appStarted = true;
            $scope.$broadcast('npkMainCtrlReady');

            if ($scope.cognitoSvc.isLoggedOn()) {
              $scope.handleLogin();
              $scope.getSettings();
            }
         }
      };
      // END READY

      $scope.ok_modal = {

        icon: "fa-star",
        title: "Uninit",
        body: "Uninit",
        accept: "OK",

        e: $('#ok_modal'),

        onAccept: function() {
          return true;
        },

        show: function() {
          this.e.modal('show');

          return this;
        },

        hide: function() {
          this.e.modal('hide');

          return this;
        },

        set: function(icon, title, body, accept, onAccept = null) {
          this.icon = icon;
          this.title = title;
          this.body = body;
          this.accept = accept;

          if (onAccept != null) {
            this.onAccept = onAccept;
          } else {
            this.onAccept = function() {
              return true;
            };
          }

          $scope.$evalAsync();
          return this;
        }
      };

      $scope.retryPromise = (operation, delay, times) => new Promise((resolve, reject) => {
         return operation()
            .then(resolve)
            .catch((reason) => {
            if (times - 1 > 0) {
               return wait(delay)
                  .then($scope.retryPromise.bind(null, operation, delay, times - 1))
                  .then(resolve)
                  .catch(reject);
            }

            return reject(reason);
         });
      });
   }])
   .controller('logonCtrl', ['$scope', '$routeParams', '$location', 'SAMLSSO', 'COGNITO_CONFIG', function($scope, $routeParams, $location, SAMLSSO, COGNITO_CONFIG) {

      $scope.active = false;
      $scope.username;
      $scope.password;
      $scope.newpassword;
      $scope.confirmpassword;
      $scope.verificationcode;

      $scope.useSamlSSO = (SAMLSSO.useSamlSSO == "true");
      if ($scope.useSamlSSO == true) {
        $scope.samlSSOURL = "https://" + SAMLSSO.SAMLDomain + "/oauth2/authorize?identity_provider=" + SAMLSSO.SAMLIdp + "&redirect_uri=" + SAMLSSO.SAMLRedirectUrl + "&response_type=CODE&client_id=" + COGNITO_CONFIG.ClientId + "&scope=email%20openid"        
      }
      

      $scope.onReady = function() {
         // console.log("logonCtrl loaded");
         $scope.$parent.startApp();
         
         code = $location.$$absUrl.match(/\?code=([a-z0-9\-]{36})/)
         if (code != null && code.length == 2) {
          console.log('Got SSO code ' + code[1]);
          //$scope.$parent.ok_modal.set("fa-exclamation-circle", "SAML Code Detected", "Processing SAML SSO Request", "OK", "").show();
          $scope.handleSamlSSO(code[1]).then((data) => {
            location.href = "/";
          })
         }
      };

      $scope.$on('$routeChangeSuccess', function() {
         
         $scope.onReady();

         if ($scope.$parent.$location.url() == "/logout") {
          $scope.signOut();
         }

      });

      $scope.signIn = function() {
        $scope.active = true;
        return $scope.$parent.cognitoSvc.authenticateUser($scope.username, $scope.password).then((data) => {
          // console.log("Successfully logged in: " + JSON.stringify(data));
          $scope.$parent.cognitoSvc.init();
          $scope.$parent.cognitoSvc.onReady.then(() => {
            $scope.$parent.handleLogin();
            $scope.$evalAsync(function() {
              $location.path('/dashboard');
            });
          });
        }).catch((err) => {
          console.log(err);
          $scope.active = false;

          var errHandlerMap = {
            NotAuthorizedException: function() {
              return false;
            },

            ResetRequiredException: function() {
              setTimeout(function() {
                $('#adminCompleteAuth_modal').modal('show');
              });
            },

            UnknownError: function() {
              return false;
            },

            PasswordResetRequiredException: function() {
              $scope.$parent.$location.path('/forgot');
            }
          };

          $scope.$parent.ok_modal.set("fa-exclamation-circle", err.code, err.message, "OK", errHandlerMap[err.code]).show();
        });
      };

      $scope.adminCompleteAuthErrors = [];
      $scope.adminCompleteAuth = function() {

        $scope.adminCompleteAuthErrors = [];

        if ($scope.confirmpassword.length < 12) {
          $scope.newpassword = "";
          $scope.confirmpassword = "";

          $('#adminCompleteAuth_modal').effect('shake');
          $scope.adminCompleteAuthErrors = ["Password must be at least 12 characters."];
          return false;
        }

        if ($scope.newpassword != $scope.confirmpassword) {
          $('#confirmpassword').addClass('error').effect('shake');
          $scope.adminCompleteAuthErrors = ["Passwords must match."];
          return false;
        }

        $("#adminCompleteAuth_submit").prop('disabled', true);

        $scope.$parent.cognitoSvc.completeAdminChallenge($scope.confirmpassword).then((data) => {
          $('#adminCompleteAuth_modal').modal('hide');
          $scope.adminCompleteAuthErrors = [];
          $scope.password = $scope.newpassword;
          $scope.signIn();
        }, (e) => {
          $scope.adminCompleteAuthErrors = [e];
          $scope.$evalAsync();
        });
      };

      $scope.resetPassword = function() {
        $scope.$parent.cognitoSvc.forgotPassword($scope.username).then((data) => {

          $("#reset_modal").modal('show');

        }).catch((e) => {
          $scope.$parent.ok_modal.set('fa-exclamation-triangle',
              'Error Resetting Password',
              e.message,
              "OK")
            .show();
        });
      };

      $scope.showResetModal = function() {
        $("#reset_modal").modal('show');
      }

      $scope.confirmReset = function() {

        if ($scope.confirmpassword.length < 12) {
          $scope.newpassword = "";
          $scope.confirmpassword = "";

          $('#adminCompleteAuth').effect('shake');
          return false;
        }

        if ($scope.newpassword != $scope.confirmpassword) {
          $('#confirmpassword').addClass('error').effect('shake');
          return false;
        }

        $("#adminCompleteAuth_submit").prop('disabled', true);

        $scope.$parent.cognitoSvc.resetPassword($scope.username, $scope.verificationcode, $scope.confirmpassword).then((data) => {
          $("#reset_modal").modal('hide');
          $scope.password = $scope.confirmpassword;
          $scope.signIn();
        }, (e) => {
          $scope.$parent.ok_modal.set(
              'fa-exclamation-triangle',
              'Error Resetting Password',
              "The following error occured while attempting a password reset: " + JSON.stringify(e),
              "OK")
            .show();
          $("#adminCompleteAuth_submit").prop('disabled', false);
        });
      };

      window.cognitoNPK = $scope.$parent.cognitoSvc;

      $scope.handleSamlSSO = function(code) {
        return $scope.$parent.cognitoSvc.authorizeViaSaml(code).then((data) => {
          if (typeof data != "undefined" && data.hasOwnProperty("id_token")) {
            return $scope.$parent.cognitoSvc.retrieveSamlCredentials(data.id_token);
          } else {
            return Promise.reject('SAML SSO response missing idToken');
          }
        });
      }

      $scope.signOut = function() {
        try {
          $scope.cognitoSvc.cognitoUser.signOut();
        } catch (e) {
          console.log("Unable to sign out CognitoUser: " + e);
        }

        localStorage.clear();
        setTimeout(function() {
          location.href = location.origin + location.pathname;
        }, 0);
      };
   }])
  .controller('dashboardCtrl', ['$scope', '$routeParams', '$timeout', '$interval', 'APIGATEWAY_URL', function($scope, $routeParams, $timeout, $interval, APIGATEWAY_URL) {

      window.dashboardCtrl = $scope;

      $scope.modalMessages = {success: [], warning: [], error: []};
      $scope.populateDashboard = function() {
        try {
          typeof $scope.$parent.npkDB;
        } catch (e) {
          return false;
        }

        $scope.campaigns_loaded = false;

        return $scope.$parent.npkDB.select('self:campaigns:', 'Campaigns').then((data) => {
          $scope.campaigns = JSON.parse(JSON.stringify(data)); //Deepcopy lol
          $scope.campaigns.totals = {hashes: 0, recovered_hashes: 0};

          var promises = [];
          $scope.active_campaigns = 0;
          $scope.inactive_campaigns = 0;
          Object.keys(data)
          .filter(e => !data[e].deleted)
          .forEach(function (e) {
            $scope.campaigns.totals.hashes += $scope.campaigns[e].hashes;
            $scope.active_campaigns += ((data[e].active) ? 1 : 0);
            $scope.inactive_campaigns += ((!data[e].active) ? 1 : 0);

            // Pre-compute last spot request event to avoid .slice() in template
            if ($scope.campaigns[e].spotRequestHistory && $scope.campaigns[e].spotRequestHistory.length > 0) {
              $scope.campaigns[e].lastSpotEvent = $scope.campaigns[e].spotRequestHistory[$scope.campaigns[e].spotRequestHistory.length - 1];
            }

            promises.push($scope.$parent.npkDB.select('self:' + e.split(':')[2] + ':nodes:', 'Campaigns'));
            promises.push($scope.$parent.npkDB.select('self:' + e.split(':')[2] + ':events:', 'Campaigns'));
          });

          return Promise.all(promises);

        }).then((data) => {
          $scope.campaigns.totals.recovered_hashes = 0;
          Object.keys(data).forEach(function(i) {
            Object.keys(data[i]).forEach(function(e) {
              keys = e.split(':');

              var campaign_id = "self:campaigns:".concat(keys[1]);

              if (typeof $scope.campaigns[campaign_id] == "undefined") {
                throw Error("Received orphaned campaign detail");
              }

              if (typeof $scope.campaigns[campaign_id][keys[2]] == "undefined") {
                $scope.campaigns[campaign_id].nodes = {};
                $scope.campaigns[campaign_id].events = {};
              }

              if (typeof $scope.campaigns[campaign_id][keys[2]][keys[3]] == "undefined") {
                $scope.campaigns[campaign_id][keys[2]][keys[3]] = {recovered_hashes: 0};
              }

              switch (keys[2]) {
                case 'nodes':
                  $scope.campaigns[campaign_id].nodes[keys[3]][keys[4].toString()] = data[i][e];

                  if (parseInt(data[i][e].recoveredHashes) > 0 && typeof $scope.campaigns[campaign_id].nodes[keys[3]].firstRecovery == "undefined") {
                    $scope.campaigns[campaign_id].nodes[keys[3]].firstRecovery = keys[4];
                  }

                  if (parseInt(data[i][e].recoveredHashes) > $scope.campaigns[campaign_id].nodes[keys[3]].recovered_hashes) {
                    $scope.campaigns[campaign_id].nodes[keys[3]].recovered_hashes = parseInt(data[i][e].recoveredHashes);
                  }

                  if (data[i][e].status == "COMPLETED" || data[i][e].status == "ERROR") {
                    $scope.campaigns[campaign_id].nodes[keys[3]].finished = keys[4];
                  }
                break;

                case 'events':
                  $scope.campaigns[campaign_id].events[keys[3]][keys[4].toString()] = data[i][e];
                break;
              }
            });
          });

          $scope.campaigns.totals.recovered_hashes = 0;
          Object.keys($scope.campaigns).forEach(function(campaign_id) {
            if (typeof $scope.campaigns[campaign_id].nodes == "undefined") {
              return false;
            }

            $scope.campaigns[campaign_id].recovered_hashes = 0;
            Object.keys($scope.campaigns[campaign_id].nodes).forEach(function(e) {

              var timedKeys = $scope.timedKeys(Object.keys($scope.campaigns[campaign_id].nodes[e]));
              var first = timedKeys.slice(0, 1)[0];
              var last  = timedKeys.slice(-1)[0];

              $scope.campaigns[campaign_id].nodes[e].last = last;
              $scope.campaigns[campaign_id].nodes[e].first = first;
              $scope.campaigns[campaign_id].nodes[e].latest = $scope.campaigns[campaign_id].nodes[e][last];

              if (typeof $scope.campaigns[campaign_id].nodes[e].firstRecovery == "undefined") {
                $scope.campaigns[campaign_id].nodes[e].firstRecovery = last;
              }

              if ($scope.campaigns[campaign_id].recovered_hashes < parseInt($scope.campaigns[campaign_id].nodes[e].recovered_hashes)) {
                $scope.campaigns[campaign_id].recovered_hashes = parseInt($scope.campaigns[campaign_id].nodes[e].recovered_hashes);
              }
            });

            $scope.campaigns.totals.recovered_hashes += $scope.campaigns[campaign_id].recovered_hashes;
          });

          $scope.campaigns_loaded = true;
          $scope.$evalAsync();

          return $scope.campaigns;

        }).catch((e) => {
          console.trace();
          console.error("Error loading dashboard:", e);
          $scope.campaigns_loaded = true;
          $scope.$evalAsync();
          throw Error(e);
        });
        // End campaigns
      };

      // Initialize now once - do not update to avoid digest loops
      $scope.now = Math.floor(Date.now() / 1000);

      // Helper function to get campaign price - avoids hasOwnProperty in templates
      $scope.getCampaignPrice = function(campaign) {
        if (!campaign) return 0;
        var accumulated = parseFloat(campaign.accumulatedPrice) || 0;
        var current = campaign.hasOwnProperty('currentFleetPrice')
          ? (parseFloat(campaign.currentFleetPrice) || 0)
          : (parseFloat(campaign.price) || 0);
        return accumulated + current;
      };

      $scope.objLength = function(what) {
        if (typeof what == "undefined") { 
          return 0;
        }

        return Object.keys(what).length;
      };

      $scope.timedKeys = function(list) {
        var newlist = [];
        list.forEach(function(e) {
          if (/^\d+$/.test(e)) {
            newlist.push(e);
          }
        });

        return newlist;
      };

      $scope.timeout = "";
      $scope.tickTock = function() {
        var result = $scope.populateDashboard();

        // Check if populateDashboard returned a promise
        if (result && typeof result.then === 'function') {
          result.then(function() {
            // Schedule next update after data is loaded
            $timeout(function() {
              $scope.tickTock();
            }, 30000);
          }).catch(function(e) {
            console.error("Error in tickTock:", e);
            // Still schedule next tick even on error
            $timeout(function() {
              $scope.tickTock();
            }, 30000);
          });
        } else {
          // If npkDB is not ready, retry after 1 second
          $timeout(function() {
            $scope.tickTock();
          }, 1000);
        }
      };

      $scope.executeCampaign = function(campaign_id) {

        $('a#start-' + campaign_id).hide();
        $('img#action-' + campaign_id).show();

        $scope.modalMessages.error = [];
        $scope.modalMessages.success = [];

        params = {
          method: 'PUT',
          url: 'https://' + APIGATEWAY_URL + '/v1/userproxy/campaign/' + campaign_id,
          headers: {},
          body: JSON.stringify($scope.order),
        };

        $.ajax($scope.$parent.cognitoSvc.signAPIRequest(params))
        .done((data) => {

          if (typeof data != "object") {
            try {
              data = JSON.parse(data);
            } catch (e) {
              data = {msg: "Error parsing response JSON.", success: false};
            }
          }

          if (data.success == false) {
            $scope.modalMessages.error = [data.msg];
          } else {
            $scope.modalMessages.success = [data.msg];
          }

          $scope.$evalAsync();

          $('#messageModal').modal('show');

          $timeout(function() {
            $scope.populateDashboard()
          }, 2000);
          
          // location.href = location.href.split('#')[0];
        }).fail(function(xhr, a, b) {

          data = xhr.responseText;

          try {
            data = JSON.parse(data);
          } catch (e) {
            data = {msg: "Error parsing response JSON.", success: false};
          }

          if (data.success == false) {
            $scope.modalMessages.error = [data.msg];
          } else {
            $scope.modalMessages.success = [data.msg];
          }

          $scope.$evalAsync();

          $('#messageModal').modal('show');
          $('img#action-' + campaign_id).hide();
          $('a#start-' + campaign_id).show();
        });
      };

      $scope.onReady = function() {
         $scope.$parent.startApp();

          window.dashboard = $scope;

          // Populate campaign details
          $scope.campaigns = {};
          $scope.active_campaigns = 0;
          $scope.inactive_campaigns = 0;
          $scope.campaigns_loaded = false;
      };

      $scope.$on('$routeChangeSuccess', function() {
         
         $scope.onReady();
         $scope.tickTock();

      });
   }])
  .controller('campaignCtrl', ['$scope', '$routeParams', '$timeout', 'pricingSvc', 'DICTIONARY_BUCKET', 'USERDATA_BUCKET', 'APIGATEWAY_URL', 'QUOTAS', 'FAMILYREGIONS', function($scope, $routeParams, $timeout, pricingSvc, DICTIONARY_BUCKET, USERDATA_BUCKET, APIGATEWAY_URL, QUOTAS, FAMILYREGIONS) {

    $scope.pricingSvc = pricingSvc;
    pricingSvc.gpuSpeeds = pricingSvc.speedsTableFor('wordlist');
    // window.campaignCtrl = $scope;

    $scope.hashType = 1000;
    $scope.showAll = false;
    $scope.showAdvanced = false;
    $scope.disabled = true;

    $scope.bestPrice = null;
    $scope.idealInstance = 'none';
    $scope.selectedFamily = false;
    $scope.selectedRegion = false;
    $scope.selectedInstance = false;
    $scope.forceRegion = false;

    $scope.rulesFiles = {Contents: [{Key: 0, Name: 'Select an Instance'}]};
    $scope.wordlistFiles = {Contents: [{Key: 0, Name: 'Select an Instance'}]};
    $scope.hashesFiles = {Contents: [{Key: 0, Name: '< None Available >'}]};

    $scope.selectedRules = [];
    $scope.selectedWordlist = [];
    $scope.selectedHashfile = "";

    $scope.upload_ready = true;
    $scope.uploading_hashes = false;
    $scope.uploadProgress = 0;
    $scope.upload_finished = false;

    $scope.familySortOrder = 'effectiveness';

    $scope.instanceOptions = [];

    $scope.families = pricingSvc.families;
    $scope.familyRegions = FAMILYREGIONS;

    // $scope.instances = {};

    $scope.toggleAdvancedView = function() {
      $scope.showAdvanced = $('#use_advanced').prop('checked');
    }

    $scope.selectFamily = function(instance) {
      $scope.selectedFamily = instance;

      $scope.selectedRegion = false;
    }

    $scope.selectRegion = function(region) {
      $scope.selectedRegion = region;

      $scope.selectedInstance = false;
    }

    $scope.selectInstance = function(instance) {
      $scope.selectedInstance = instance;

      // Advisory: score ONLY the selected instance across all enabled regions (one config),
      // lazily. pricingSvc caches per type, so re-selecting makes no new request. Never
      // rejects. Store { score, region } from the best region so the badge can name it.
      if (instance && instance.instanceType) {
        pricingSvc.getSpotScore(instance.instanceType).then(function(r) {
          $scope.spotScores[instance.instanceType] = (r && r.best)
            ? { score: r.best.score, region: r.best.region }
            : { score: null, region: null };
          $scope.$applyAsync();
        });
      }

      $scope.updateTotalKeyspace();
      $scope.buildSliders();
    }

    $scope.setFamilySortOrder = function(method) {
      $scope.familySortOrder = method;
    }

    $scope.settingOptions = false

    $scope.getInstanceOptions = async function() {
      if ($scope.settingOptions) {
        return false;
      }

      $scope.settingOptions = true;
      $scope.instanceOptions = [];

      try {
        await pricingSvc.loadCatalog();
      } catch (err) {
        console.error('Unable to load GPU catalog', err);
        $scope.settingOptions = false;
        return false;
      }

      $scope.families = pricingSvc.families;
      // Catalog is now loaded: rebuild the speeds table so benchmarked speeds apply.
      pricingSvc.gpuSpeeds = pricingSvc.speedsTableFor($scope.attackType == 3 ? 'mask' : 'wordlist');
      $scope.$applyAsync();

      await Promise.all(Object.keys(pricingSvc.families).map(async (gpu) => {

        pricingSvc.getFamilySpotPriceHistory(gpu).then((data) => {

          if (data[gpu].length > 0) {
            const cheapest = data[gpu].reduce((cheapest, option) => {
              option.instances.forEach(instance => {
                  if (cheapest == 0 || instance.price < cheapest) {
                    cheapest = instance.price;
                  }
              });

              return cheapest;
            }, 0);

            const effectiveness = (!pricingSvc.gpuSpeeds?.[gpu]?.[$scope.hashType] || !cheapest) ?
              0 : pricingSvc.gpuSpeeds[gpu][$scope.hashType] / cheapest;

            $scope.instanceOptions.push({
              gpu,
              cost: data[gpu],
              performance: pricingSvc.gpuSpeeds?.[gpu]?.[$scope.hashType] ?? 0,
              cheapest,
              effectiveness
            });

            $scope.$evalAsync();
            $scope.pricesLoaded = true;

          }
        });
      }));

      $scope.settingOptions = false;
    };

    $scope.catalogRefreshing = false;

    // Spot placement score (1..10) for the SELECTED instance, scored lazily on select
    // (see selectInstance) and cached per selection. null = unknown/unselected → badge
    // shows "—". Advisory only; never blocks.
    $scope.spotScores = {};
    $scope.spotScoreFor = function(type) {
      var s = $scope.spotScores[type];
      return (s && typeof s.score === 'number') ? s.score : null;
    };
    $scope.spotScoreRegion = function(type) {
      var s = $scope.spotScores[type];
      return (s && s.region) ? s.region : null;
    };
    $scope.spotScoreClass = function(type) {
      var s = $scope.spotScoreFor(type);
      if (s === null) { return 'badge-secondary'; }
      if (s <= 3) { return 'badge-danger'; }
      if (s <= 6) { return 'badge-warning'; }
      return 'badge-success';
    };

    $scope.refreshCatalog = async function() {
      if ($scope.catalogRefreshing) {
        return false;
      }

      $scope.catalogRefreshing = true;
      $scope.pricesLoaded = false;

      try {
        await pricingSvc.loadCatalog(true);
        $scope.families = pricingSvc.families;
        // Scores are scored lazily on instance select; refresh clears the stale map so a
        // re-select re-scores. (pricingSvc caches per selection across the session.)
        $scope.spotScores = {};
      } catch (err) {
        console.error('Unable to refresh GPU catalog', err);
      }

      $scope.catalogRefreshing = false;
      $scope.$applyAsync();

      // Re-run the picker with the refreshed catalog (no-op if one is in flight).
      await $scope.getInstanceOptions();
      $scope.pricesLoaded = true;
      $scope.$applyAsync();
    };

    $scope.pricesLoaded = false;
    $scope.rules_loading = true;
    $scope.wordlist_loading = true;

    $scope.$parent.npkDB.listBucketContents(DICTIONARY_BUCKET.name, "rules/", DICTIONARY_BUCKET.region).then((data) => {
      Object.keys(data.Contents).forEach(function (e) {
        data.Contents[e].Name = data.Contents[e].Key.split('/')[1].split('.').slice(0, -1).join('.');
      });

      $scope.rulesFiles = data;
      $scope.rules_loading = false;
      $scope.$evalAsync(function() {
        // Refresh the multiSelect plugin only if it's currently active
        // (i.e., wordlist attacks are enabled). Otherwise, toggleWordlist()
        // will initialize it fresh when the user enables wordlist attacks.
        if ($scope.use_wordlist) {
          $timeout(function() {
            $('#rules_select').multiSelect('refresh');
          });
        }
      });
    });

    $scope.$parent.npkDB.listBucketContents(DICTIONARY_BUCKET.name, "wordlist/", DICTIONARY_BUCKET.region).then((data) => {
      Object.keys(data.Contents).forEach(function (e) {
        data.Contents[e].Name = data.Contents[e].Key.split('/')[1].split('.').slice(0, -1).join('.');
      });

      $scope.wordlistFiles = data;
      $scope.wordlist_loading = false;
      $scope.$evalAsync();
      // $('#wordlist_select').multiSelect('refresh');
    });

    $scope.$watch('selectedInstance', function() {
      $scope.buildSliders();
    });

    $scope.isSalted = function() {
      var result = false;
      Object.keys($scope.pricingSvc.hashTypes).forEach(function(e) {
        if ($scope.pricingSvc.hashTypes[e] == $scope.hashType) {
          result = (e.indexOf('$salt') >= 0 || e.indexOf('crypt') >= 0);
          // console.log(e);
        }
      });

      return result;
    };

    $scope.knownMetadata = {};
    $scope.retrievingMetadata = 0;
    $scope.retrieveS3Metadata = function(bucket, key, region) {

      bucket = (bucket == "self") ? USERDATA_BUCKET.name : bucket;
      bucket = (bucket == "dict") ? DICTIONARY_BUCKET.name : bucket;

      if (typeof $scope.knownMetadata[bucket + ":" + key] != "undefined") {
        return new Promise((success, failure) => {
          success($scope.knownMetadata[bucket + ":" + key]);
        });
      }

      $scope.retrievingMetadata++;

      return new Promise((success, failure) => {
        $scope.$parent.npkDB.headObject(bucket, key, region).then((data) => {
          $scope.knownMetadata[bucket + ":" + key] = data.Metadata;

          $scope.retrievingMetadata--;

          return success(data.Metadata);
        });
      });
    }

    $scope.use_wordlist = false;
    $scope.toggleWordlist = function() {
      $('#use_wordlist').prop('checked', !$('#use_wordlist').prop('checked'))
      $scope.use_wordlist = $('#use_wordlist').prop('checked');

      if ($scope.use_wordlist) {
        $scope.wordlistKeyspace = 1;
        $('#wordlistConfig').css('opacity', 1);
        $('#wordlist_select').prop('disabled', false);
        // Defer multiSelect init to next digest so Angular renders <option> elements first
        $timeout(function() {
          $('#rules_select').multiSelect();
        });
      } else {
        $scope.selectedRules = [];
        $scope.selectedWordlist = [];
        $scope.wordlistKeyspace = 0;
        $('#wordlistConfig').css('opacity', 0.4);
        $('#wordlist_select').prop('disabled', true);
        $('#rules_select').multiSelect('destroy');
      }
    }

    $scope.selectedHashes = [];
    $scope.$watch('selectedHashes', function() {
      if ($scope.selectedHashes.length > 1) {
        $scope.selectedHashes.pop();
      }
    });

    $scope.$watch('selectedWordlist', function() {
      if ($scope.selectedWordlist.length > 1) {
        $scope.selectedWordlist.pop();
      }

      $scope.updateWordlistAttack();
    });

    $scope.$watch('selectedInstance', function() {
      $scope.updateWordlistAttack();
    });

    $scope.$watch('use_wordlist', function() {
      $scope.updateWordlistAttack();
    });

    $scope.$watch('selectedRules', function() {
      $scope.updateWordlistAttack();
    });

    $scope.$watch('hashType', function() {
      $scope.getInstanceOptions();
      $scope.updateWordlistAttack();

      if ($scope.selectedInstance != "none" && !!$scope.selectedInstance) {
        $scope.maskDuration = Math.floor($scope.maskKeyspace / (pricingSvc.gpuSpeeds?.[$scope.selectedFamily.gpu]?.[$scope.hashType] || 1) / pricingSvc.families[$scope.selectedFamily.gpu].instances[$scope.selectedInstance.instanceType].gpuCount)
      }

      $scope.updateTotalKeyspace();
    });

    $scope.wordlistAttackStats = {
      wordlist: {lines: 0, size: 0},
      rules: {lines: 0, size: 0},
      total: {keyspace: 0, size: 0, requiredDuration: 0}
    };

    $scope.updateWordlistAttack = function() {
      var promises = [];
      $scope.selectedWordlist.forEach(function(e) {
        promises.push($scope.retrieveS3Metadata('dict', e.Key, DICTIONARY_BUCKET.region));
      });

      $scope.selectedRules.forEach(function(e) {
        promises.push($scope.retrieveS3Metadata('dict', e.Key, DICTIONARY_BUCKET.region));
      });

      if (!$scope.selectedInstance) {
        $scope.updateTotalKeyspace();
        return Promise.resolve(true);
      }

      return Promise.all(promises).then((data) => {
        $scope.wordlistAttackStats = {
          wordlist: {lines: 0, size: 0},
          rules: {keyspace: 1, lines: 0, size: 0},
          total: {keyspace: 0, size: 0, requiredDuration: 0}
        };

        bucket = DICTIONARY_BUCKET.name;

        $scope.selectedWordlist.forEach(function(e) {
          var metadata = $scope.knownMetadata[bucket + ":" + e.Key];
          $scope.wordlistAttackStats.wordlist.lines += parseInt(metadata.lines);
          $scope.wordlistAttackStats.wordlist.size += parseInt(metadata.size);
        });

        $scope.selectedRules.forEach(function(e) {
          var metadata = $scope.knownMetadata[bucket + ":" + e.Key];
          $scope.wordlistAttackStats.rules.keyspace *= parseInt(metadata.lines);
          $scope.wordlistAttackStats.rules.lines += parseInt(metadata.lines);
          $scope.wordlistAttackStats.rules.size += parseInt(metadata.size);
        });

        $scope.wordlistAttackStats.wordlist.lines = ($scope.wordlistAttackStats.wordlist.lines < 1) ? 1 : $scope.wordlistAttackStats.wordlist.lines;
        $scope.wordlistAttackStats.rules.lines = ($scope.wordlistAttackStats.rules.lines < 1) ? 1 : $scope.wordlistAttackStats.rules.lines;

        $scope.wordlistAttackStats.total.keyspace = $scope.wordlistAttackStats.wordlist.lines * $scope.wordlistAttackStats.rules.keyspace;
        $scope.wordlistAttackStats.total.size = $scope.wordlistAttackStats.wordlist.size + $scope.wordlistAttackStats.rules.size;

        $scope.wordlistAttackStats.total.requiredDuration = Math.floor($scope.wordlistAttackStats.total.keyspace / (pricingSvc.gpuSpeeds?.[$scope.selectedFamily.gpu]?.[$scope.hashType] || 1) / pricingSvc.families[$scope.selectedFamily.gpu].instances[$scope.selectedInstance.instanceType].gpuCount)

        $scope.$evalAsync();
      });
    }

    $scope.$watch('wordlistAttackStats.total.keyspace', function() {
      $scope.updateTotalKeyspace();
    });

    $scope.$watch('maskKeyspace', function() {
      $scope.updateTotalKeyspace();
    });

    $scope.attackType = 0;
    $scope.attackTypeDescription = {
      "-": "None (No attack types enabled)",
      "i": "Invalid (Conflicting options selected)",
      0: "(Use Rules)",
      3: "(Mask Only)",
      6: "(Hybrid; Dictionary + Mask)"
    };

    $scope.totalKeyspace = 0;
    $scope.totalDuration = 0;
    $scope.updateTotalKeyspace = function() {

      if (!!$scope.selectedInstance) {

        $scope.totalKeyspace = (($scope.use_mask) ? $scope.maskKeyspace : 1) * (($scope.use_wordlist) ? $scope.wordlistAttackStats.total.keyspace : 1);
        $scope.totalDuration = $scope.totalKeyspace / (($scope.selectedInstance != "none") ? (pricingSvc.families[$scope.selectedFamily.gpu].instances[$scope.selectedInstance.instanceType].gpuCount * (pricingSvc.gpuSpeeds[$scope.selectedFamily.gpu][$scope.hashType])) : 1);

        $scope.updateCoverage();
      }
      
      $scope.compileManualCommands();

      if ($scope.useTargetOverride) {
        console.log(1);
        if ($scope.use_mask || $scope.use_wordlist) {
          console.log(2);
          $scope. attackType = "i";
          return true;
        }

        $scope.attackType = 3;
        return true;
      }

      if ($scope.selectedRules.length > 0) {
        $scope.attackType = 0;
        return true;
      }

      if ($scope.use_wordlist) {
        if ($scope.use_mask) {
          $scope.attackType = 6;
        } else {
          $scope.attackType = 0;
        }

        return true;
      }

      if ($scope.use_mask) {
        $scope.attackType = 3;
        return true;
      }

      $scope.attackType = '-';
      return true;
    };

    $scope.totalCoverage = 0;
    $scope.instanceCount = 0;
    $scope.instanceDuration = 0;
    $scope.totalPrice = 0;

    $scope.updateCoverage = function() {
      if ($scope.selectedInstance == "none") {
        return false;
      }

      var countDuration = $scope.totalDuration / $scope.instanceCount;
      $scope.totalCoverage =  (($scope.instanceDuration * 60 * 60) / countDuration) * 100;
      $scope.totalPrice = $scope.selectedInstance.price * $scope.instanceCount * $scope.instanceDuration;
    };

    $scope.use_mask = false;
    $scope.toggleMask = function() {
      $('#use_mask').prop('checked', !$('#use_mask').prop('checked'));
      $scope.use_mask = $('#use_mask').prop('checked');

      if ($scope.use_mask) {
        $scope.mask = "";
        $scope.maskKeyspace = 1;
        $('#maskConfig').css('opacity', 1);
        $('#maskConfig button').each(function(i, e) { $(e).prop('disabled', false)});
      } else {
        $scope.mask = "";
        $scope.maskKeyspace = 0;
        $('#maskConfig').css('opacity', 0.4);
        $('#maskConfig button').each(function(i, e) { $(e).prop('disabled', true)});
      }

      $scope.updateTotalKeyspace();
    };

    $scope.toggleManual = function() {
      $('#use_manual').prop('checked', !$('#use_manual').prop('checked'));
      $scope.use_manual = $('#use_manual').prop('checked');

      if ($scope.use_manual) {
        $scope.manual_arguments = "";
        $('manual_arguments').prop('disabled', false);
        $('useTargetOverride').prop('disabled', false);
        $('#manualConfig').css('opacity', 1);
      } else {
        $scope.manual_arguments = "";
        $('manual_arguments').prop('disabled', true);
        $('useTargetOverride').prop('disabled', true);
        $('#manualConfig').css('opacity', 0.4);
      }

      $scope.updateTotalKeyspace();
    }

    $scope.$watch('useTargetOverride', function() {
      if ($scope.useTargetOverride) {
        $scope.mask = "< Manual Mask Enabled >";
        $('#maskConfig button').each(function(i, e) { $(e).prop('disabled', true)});
      } else {
        $scope.mask = "";
        $('#maskConfig button').each(function(i, e) { $(e).prop('disabled', false)});
      }
    });

    $scope.$watch('useTargetOverride', function() {
      $scope.updateTotalKeyspace();
    });

    $scope.$watch('attackType', function() {
      $scope.compileManualCommands();

      pricingSvc.gpuSpeeds = pricingSvc.speedsTableFor('wordlist');
      if ($scope.attackType == 3) {
        pricingSvc.gpuSpeeds = pricingSvc.speedsTableFor('mask');
      }

      $scope.getInstanceOptions();
    });

    $scope.$watch('manual_arguments', function() {
      $scope.compileManualCommands();
    });

    $scope.$watch('target_override', function() {
      $scope.compileManualCommands();
    });


    $scope.manual_command = "";
    $scope.keyspace_command = "";
    $scope.compileManualCommands = function() {
      if (!$scope.use_manual) {
        $scope.manual_command = "";
        $scope.keyspace_command = "";
        return false;
      }

      if ($scope.useTargetOverride && ($scope.use_mask || $scope.use_wordlist)) {
        $scope.manual_command = "< Invalid Campaign Configuration >";
        $scope.keyspace_command = false;
        return false;
      }

      var args = [
        "./hashcat/hashcat.bin",
        "--quiet",
        "-O",
        "-w",
        "4",
        "-m",
        $scope.hashType,
        "-a",
        $scope.attackType,
      ];

      if ($scope.attackType == 0) {
        $scope.selectedRules.forEach(function(e) {
          console.log(e);
          args.push("-r");
          args.push(e.Key);
        });
      }

      args.push($scope.manual_arguments);

      args.push("hashes.txt");

      if ([0,6].indexOf($scope.attackType) >= 0) {
        $scope.selectedWordlist.forEach(function(f) {
          args.push(f.Key);
        });
      }

      if ([3,6].indexOf($scope.attackType) >= 0) {
        if ($scope.useTargetOverride) {
          args.push($scope.target_override);
        } else {
          args.push($scope.mask);
        }
      }

      $scope.manual_command = args.join(" ");

      switch($scope.attackType) {
        case '0':
          $scope.keyspace_command = false;
        break;

        case '3':
          if ($scope.useTargetOverride) {
            $scope.keyspace_command = "/root/hashcat/hashcat64.bin --keyspace -a 3 " + $scope.target_override;
          } else {
            $scope.keyspace_command = "/root/hashcat/hashcat64.bin --keyspace -a 3 " + $scope.mask;
          }
        break;

        case '6':
          $scope.keyspace_command = false;
        break;
      }
    }

    $scope.mask = "";
    $scope.maskKeyspace = 1;
    $scope.maskDuration = 0;
    $scope.extendMask = function(value) {

      switch (value) {
        case "?l":
          $scope.maskKeyspace *= 26;
        break;

        case "?u":
          $scope.maskKeyspace *= 26;
        break;

        case "?d":
          $scope.maskKeyspace *= 10;
        break;

        case "?s":
          $scope.maskKeyspace *= 33;
        break;

        case "?a":
          $scope.maskKeyspace *= 95;
        break;

        case "?b":
          $scope.maskKeyspace *= 256;
        break;

        default:
          throw Error("Unsupported mask key: " + value);
          return false;
        break;
      }

      if ($scope.selectedInstance) {
        $scope.maskDuration = Math.floor($scope.maskKeyspace / (pricingSvc.gpuSpeeds?.[$scope.selectedFamily.gpu]?.[$scope.hashType] || 1) / pricingSvc.families[$scope.selectedFamily.gpu].instances[$scope.selectedInstance.instanceType].gpuCount)
      }

      $scope.mask += value;
      return true;
    };

    $scope.reduceMask = function() {
      var oldmask = $scope.mask;
      $scope.mask = "";
      $scope.maskKeyspace = 1;

      var result = true;
      oldmask.split('?').slice(1, -1).forEach(function(e) {
        if (!$scope.extendMask('?' + e)) {
          result = false;
        }
      });

      return result;
    };

    $scope.wordlistKeyspace = 0;

    $scope.view_layout = QUOTAS;

    $scope.quotaFor = function(instanceType) {
      if (typeof instanceType == "undefined") {
        return false;
      }

      if (typeof instanceType == "n") {
        return 0;
      }

      return Object.keys(pricingSvc.families).reduce((limit, gpu) => {
        if (!pricingSvc.families[gpu].instances?.[instanceType]) return limit;

        let cpus = pricingSvc.families[gpu].instances?.[instanceType].vcpu;
        let code = pricingSvc.families[gpu].quotaCode;
        limit = Object.keys(QUOTAS).reduce((acc, cur) => {
          if (!QUOTAS[cur]?.[code]) return acc;

          acc[cur] = QUOTAS[cur]?.[code]
          return acc;
        }, {});

        return limit;
      });
    }

    $scope.quotas = QUOTAS;

    $scope.uploadHashFile = function() {
      var file = $('#hashfile')[0].files[0];

      if (!file) {
        return false;
      }

      $scope.upload_ready = false;
      $scope.uploading_hashes = true;
      $scope.$evalAsync();

      $('#textuploadbtn').hide();
      var uploader = new AWS.S3.ManagedUpload({
        params: {Bucket: USERDATA_BUCKET.name, Key: AWS.config.credentials.identityId + "/uploads/" + file.name, Body: file.slice(0, file.length), ContentType: "text/plain"}
      })
      .on('httpUploadProgress', function(evt) {
        $scope.uploadProgress = Math.floor(evt.loaded / file.size * 100);
        $scope.$evalAsync();
      })
      .send(function(err, result) {
        if (err) {
          console.log("Upload failed. " + err);
          return false;
        }

        console.log("Success");
        $scope.uploading_hashes = false;
        $scope.upload_finished = true;
        $scope.uploadedFile = file.name;
        $scope.$evalAsync();

        $scope.getHashFiles();
      });
    };

    $scope.uploadHashText = function() {

      var body = $('#hashes_paste').val();
      var filename = "console_upload_" + new Date().toISOString();

      if (body == "") {
        $scope.orderWarnings.push("You probably didn't mean to create an empty hashfile.");
        $('#orderErrorModal').modal('show');
        return false;
      }

      $scope.upload_ready = false;
      $scope.uploading_hashes = true;
      $('#fileuploadbtn').hide();

      var uploader = new AWS.S3.ManagedUpload({
        params: {Bucket: USERDATA_BUCKET.name, Key: AWS.config.credentials.identityId + "/uploads/" + filename, Body: body, ContentType: "text/plain"}
      })
      .on('httpUploadProgress', function(evt) {
        $scope.uploadProgress = Math.floor(evt.loaded / evt.total * 100);
        $scope.$evalAsync();
      })
      .send(function(err, result) {
        if (err) {
          console.log("Upload failed. " + err);
          return false;
        }

        $scope.uploading_hashes = false;
        $scope.upload_finished = true;
        $scope.uploadedFile = filename;
        $scope.$evalAsync();

        $scope.getHashFiles();
      });
    };

    $scope.uploadedFile = null;

    $scope.getHashFiles = function() {
      $scope.$parent.npkDB.listBucketContents(USERDATA_BUCKET.name, "self/uploads/", USERDATA_BUCKET.region).then((data) => {
        Object.keys(data.Contents).forEach(function (e) {
          if (data.Contents[e].Key.indexOf('.') > 0) {
            data.Contents[e].Name = data.Contents[e].Key.split('/')[2].split('.').slice(0, -1).join('.');
          } else {
            data.Contents[e].Name = data.Contents[e].Key.split('/')[2];
          }

          if ($scope.uploadedFile == data.Contents[e].Key.split('/')[2]) {
            $scope.selectedHashes = [data.Contents[e]];
          }
        });

        $scope.hashesFiles = data;
        $scope.hashfiles_loading = false;
        $scope.$evalAsync();
      });
    }

    $scope.order = {};
    $scope.orderErrors = [];
    $scope.orderWarnings = [];
    $scope.verifyOrder = function() {
      $scope.orderErrors = [];
      $scope.orderWarnings = [];

      if (!$scope.selectedInstance) {
        $scope.orderErrors.push("Select an instance.")
      }

      if ($scope.totalCoverage < 100) {
        $scope.orderWarnings.push("Coverage below 100% is a really bad idea. Consider revising your order to ensure a more thorough campaign.");
      }

      if ($scope.selectedHashes.length < 1) {
        console.log($scope.orderErrors.push("Select a target hash list first."));
      }

      if ($scope.selectedHashes.length > 1) {
        $scope.orderErrors.push("Only one target hash list may be chosen.");
      }
      
      if (!$scope.use_wordlist && !$scope.use_mask && !$scope.useTargetOverride) {
        $scope.orderErrors.push("Select an attack type.")
      }

      if ($scope.use_wordlist) {
        if ($scope.selectedWordlist.length < 1) {
          $scope.orderErrors.push("Select a dictionary file.");
        }

        if ($scope.selectedRules.length < 1) {
          $scope.orderWarnings.push("No rule files are selected. Consider adding some.");
        }
      }

      if ($scope.use_manual) {
        $scope.orderWarnings.push("Custom parameters may affect performance, making coverage estimates inaccurate. You must account for this yourself.");
      }

      if ($scope.useTargetOverride) {
        $scope.orderWarnings.push("Coverage estimates cannot be provided for manual masks. You must account for this yourself.");

        if ($scope.use_mask) {
          $scope.orderErrors.push("Manual masks cannot be combined with the mask builder.")
        }

        if ($scope.use_wordlist) {
          $scope.orderErrors.push("Manual masks cannot be combined with wordlist attacks.")
        }
      }

      var hasShellChars = false
      "|$[]{}()<>'\"\\`&".split("").forEach(function(c) {
        if ($scope.manual_arguments.indexOf(c) > -1) {
          hasShellChars = true;
        }
      });

      if (hasShellChars) {
        $scope.orderWarnings.push("Manual arguments are parameterized, and therefore do not support shell control characters. This command might not do what you expect.");
      }

      if ($scope.use_mask) {
        $scope.extendMask('?l');

        if (!$scope.reduceMask()) {
          $scope.orderErrors.push("Invalid Mask.");
        }

        if ($scope.mask == "") {
          $scope.orderWarnings.push("Mask cannot be empty. Set a mask or disable the mask attack.");
        }
      }

      if ($scope.instanceCount < 1 || $scope.instanceCount > $scope.selectedInstance.limit) {
        $scope.orderErrors.push("Invalid instance count.");
      }

      if ($scope.instanceDuration < 1 || $scope.instanceDuration > 24) {
        $scope.orderErrors.push("Invalid instance duration.");
      }

      if ($scope.instanceCount > 1 && $scope.instanceCount > $scope.instanceDuration / 2) {
        $scope.orderWarnings.push("Fewer instances with longer durations are more effective. Consider revising your count and duration.");
      }

      // TODO: Implement max price here.
      /*if ($scope.totalPrice > 100) {
        $scope.orderWarnings.push(`Total price exceeds campaign limit of ${}. Your instances may terminate earlier than you intend.`);
      }*/

      if ($scope.orderErrors.length > 0) {
        $('#orderErrorModal').modal('show');

        return false;
      }

      $scope.order = {
        region: $scope.selectedRegion.region,
        instanceType: $scope.selectedInstance.instanceType,
        hashFile: $scope.selectedHashes[0].Key.split('/').slice(1).join('/'),
        hashFileUrl: "...",
        hashType: $scope.hashType,
        instanceCount: $scope.instanceCount,
        instanceDuration: $scope.instanceDuration,
        priceTarget: $scope.totalPrice
      }

      if ($scope.use_mask) {
        $scope.order.mask = $scope.mask;
      }

      if ($scope.use_wordlist) {
        $scope.order.dictionaryFile = $scope.selectedWordlist[0].Key,
        $scope.order.rulesFiles     = $scope.selectedRules.map(function(e) {
          return e.Key;
        });
      }

      if ($scope.use_manual) {
        $scope.order.manualArguments = $scope.manual_arguments;

        if ($scope.useTargetOverride) {
          $scope.order.manualMask = $scope.target_override;
        }
      }

      $scope.$parent.npkDB.s3.getSignedUrl('getObject', {
        Bucket: USERDATA_BUCKET.name,
        Key: AWS.config.credentials.identityId + '/' + $scope.order.hashFile,
        Expires: 3600
      }, function(err, url) {
        if (err) {
          throw Error(err);
        }
        
        $scope.order.hashFileUrl = url;
        $('#orderModal').modal('show');
      });

    }

    $scope.submittingOrder = true;
    $scope.orderResponse = {success: false};
    $scope.submitOrder = function() {

      $scope.orderErrors = [];
      $scope.orderWarnings = [];
      $scope.submittingOrder = true;

      $('#orderModal').modal('hide');
      $('#orderResponseModal').modal('show');

      params = {
        method: 'POST',
        url: 'https://' + APIGATEWAY_URL + '/v1/userproxy/campaign',
        headers: {},
        body: JSON.stringify($scope.order),
      }

      $.ajax($scope.cognitoSvc.signAPIRequest(params))
      .done((data) => {
        $scope.submittingOrder = false;
        
        $scope.orderResponse = data;
        $scope.campaignId = data.campaignId;
        $scope.$evalAsync();
      
      })
      .fail((data) => {
        $('#orderResponseModal').modal('hide');
        $scope.submittingOrder = false;

        var response = {};

        try {
          response = JSON.parse(data.responseText);
        } catch (e) {
          response = {msg: "Unable to parse response as JSON", success: false};
        }

        $scope.orderErrors = [response.msg];
        $scope.orderWarnings = [];
        $scope.$evalAsync();
        $('#orderErrorModal').modal('show');
      });
    }

    $scope.maxInstances = "0";
    $scope.buildSliders = function() {

      if (!$scope.selectedInstance) return false;

      if ($scope.instanceCount > $scope.selectedInstance.limit) {
        $scope.instanceCount = $scope.selectedInstance.limit;
      }

      if ($scope.selectedInstance.limit > 0) {
        $("#instance_count").data("ionRangeSlider").update({
          min: 0,
          max: $scope.selectedInstance.limit,
          block: false
        });
      } else {
        $("#instance_count").data("ionRangeSlider").update({
          min: 0,
          max: 0,
          block: true
        });
      }  
    };

    $scope.onReady = function() {
      $scope.$parent.startApp();
      // $scope.updateInstances();

      $scope.toggleMask();
      $scope.toggleWordlist();
      $scope.toggleManual();

      $scope.getInstanceOptions();

      $scope.getHashFiles();

      $timeout(function() {
        $('#rules_select').multiSelect();
        $('#rules_select').multiSelect('destroy');
        // $('#wordlist_select').multiSelect();
      });

      $("#instance_count").ionRangeSlider({
        type: "single",
        min: 0,
        max: 1,
        step: 1,
        grid: true,
        grid_num: 1,
        grid_snap: true,
        block: true
      });

      $("#instance_duration").ionRangeSlider({
        type: "single",
        min: 0,
        max: 24,
        step: 1,
        grid: true,
        grid_num: 1,
        grid_snap: true,
        prettify: function(num) {
          return num + " Hours";
        }
      });

      $('[data-toggle="tooltip"]').tooltip();
      
    };

    $scope.$on('$routeChangeSuccess', function() {

      $scope.onReady();
    });
  }])
  .controller('filesCtrl', ['$scope', '$timeout', '$routeParams', '$location', 'USERDATA_BUCKET', function($scope, $timeout, $routeParams, $location, USERDATA_BUCKET) {

    $scope.files = {};
    $scope.basePath = "";
    $scope.pathTree = {};
    $scope.files_loading = true;
    $scope.populateFiles = function() {
      $scope.$parent.npkDB.listBucketContents(USERDATA_BUCKET.name, "self/" + $scope.basePath, USERDATA_BUCKET.region).then((data) => {
        Object.keys(data.Contents).forEach(function (e) {
          $scope.files[data.Contents[e].Key] = data.Contents[e];
        });

        $scope.pathTree = $scope.getPathTree(Object.keys($scope.files));
        $scope.files_loading = false;
        $scope.$evalAsync();
      });
    }

    $scope.large_file_uploading = false;
    $scope.largeFileSubmit = function() {
      $scope.large_file_uploading = true;

      var filename = $('#largeFileInput').val().split('\\').slice(-1)[0];
      var key = AWS.config.credentials.identityId + "/uploads/" + filename
      $scope.watchForFile(key);
    }

    $scope.delay = function(t, v) {
       return new Promise(function(resolve) { 
           setTimeout(resolve.bind(null, v), t)
       });
    }

    $scope.watchForFile = function(key) {
      return new Promise((success, failure) => {
        if (Object.keys($scope.files).indexOf(key) < 0) {
          $scope.populateFiles();

          return $scope.delay(1000).then(() => $scope.watchForFile(key));
        }

        $scope.large_file_uploading = false;
        $scope.$evalAsync();

        return success(true);
      });
    }


    $scope.generatePresignedPost = function() {

      var s3 = new AWS.S3({ region: USERDATA_BUCKET.region });
      var filename = $('#largeFileInput').val().split('\\').slice(-1)[0];
      var key = AWS.config.credentials.identityId + "/uploads/" + filename

      s3.createPresignedPost({
        Bucket: USERDATA_BUCKET.name,
        Fields: {
          key: key
        },
        ContentType: "text/plain"
      }, (err, data) => {
        $('form#largeFile').attr('action', data.url);

        $('div#s3HiddenElems').empty();

        data.fields['key'] = key;
        Object.keys(data.fields).forEach((key) => {
          $('div#s3HiddenElems').append(`<input type="hidden" name="${key}" value="${data.fields[key]}" />`);
        });
        console.log(data);
        $scope.$evalAsync();
      });
    }

    $scope.objLength = function(what) {
      if (typeof what == "undefined") { 
        return 0;
      }

      return Object.keys(what).length;
    };

    $scope.deleteS3Item = function(key) {
      console.log(key);
      $scope.$parent.npkDB.s3.deleteObject({
        Bucket: USERDATA_BUCKET.name,
        Key: key
      }, function(err, data) {
        if (err) {
          console.log(err);
        } else {
          delete $scope.files[key];
          $scope.populateFiles();
          $scope.$evalAsync();
        }
      });
    };

    $scope.getPathTree = function(paths) {
      var pathTree = {};
      paths.forEach(path => {
        var levels = path.split("/");
        var file = levels.pop();

        levels.reduce((prev, lvl, i) => {
          if (levels.length - i - 1) {
            return prev[lvl] = prev[lvl] || {};
          } else {
            var tmp = (prev[lvl] || {});
            tmp[file] = path;
            return prev[lvl] = tmp;
          } 
        }, pathTree);
      });

      return pathTree;
    }

    $scope.typeOf = function(what) {
      return typeof what;
    }

    $scope.signedUrlOf = function(file) {
      return $scope.$parent.npkDB.getSignedUrl('getObject', {
        Bucket: USERDATA_BUCKET.name,
        Key: file,
        ResponseContentType: "text/plain"
      });
    }

    $scope.onReady = function() {
      $scope.$parent.startApp();

      if (!!$routeParams.basePath) {
        $scope.basePath = $routeParams.basePath;
        console.log($scope.basePath);
      }

      $scope.populateFiles();
    };

    $scope.$on('$routeChangeSuccess', function() {
       
       $scope.onReady();
    });
  }])
  .controller('cmCtrl', ['$scope', '$routeParams', '$location', '$timeout', '$interval', 'USERDATA_BUCKET', 'pricingSvc', function($scope, $routeParams, $location, $timeout, $interval, USERDATA_BUCKET, pricingSvc) {

    $scope.data = {};
    $scope.campaigns = {};
    $scope.campaigns_loaded = false;

    $scope.first = 0;
    $scope.firstRecovery = 0;
    $scope.last = 0;
    $scope.selected_campaign = null;
    $scope.manifest = {};

    $scope.gpus = {};

    const buildGpus = () => {
      $scope.gpus = Object.keys(pricingSvc.families).reduce((gpus, family) => {
        Object.keys(pricingSvc.families[family].instances).forEach((instance) => {
          const { gpuCount: gpu, vcpu } = pricingSvc.families[family].instances[instance];

          gpus[instance] = {
            gpu,
            vcpu,
            family
          };
        });

        return gpus;
      }, {});
    };

    // Wait for auth to initialize the signer before loading the catalog:
    // loadCatalog() issues a SigV4-signed GET and cognitoSigner is null until
    // onReady resolves, so firing at controller-init races logon and throws
    // "Cannot read properties of null (reading 'sign')", leaving gpus empty.
    function initCatalog() {
      pricingSvc.loadCatalog().then(() => {
        buildGpus();
        $scope.$applyAsync();
      }).catch((err) => {
        console.error('Unable to load GPU catalog', err);
      });
    }

    var cognitoReady = $scope.$parent.cognitoSvc && $scope.$parent.cognitoSvc.onReady;
    if (cognitoReady && typeof cognitoReady.then === 'function') {
      cognitoReady.then(initCatalog, initCatalog);
    } else {
      initCatalog();
    }

    // Apply the tooltips after campaigns are loaded.
    $scope.$watch('campaigns_loaded', function() {
      $scope.$$postDigest(function() {
        $('[data-toggle="tooltip"]').tooltip();
      });
    });

    // Add now property for time percentage calculations (static value)
    $scope.now = Math.floor(Date.now() / 1000);

    // Helper function to get campaign price - avoids hasOwnProperty in templates
    $scope.getCampaignPrice = function(campaign) {
      if (!campaign) return 0;
      var accumulated = parseFloat(campaign.accumulatedPrice) || 0;
      var current = campaign.hasOwnProperty('currentFleetPrice')
        ? (parseFloat(campaign.currentFleetPrice) || 0)
        : (parseFloat(campaign.price) || 0);
      return accumulated + current;
    };

    $scope.getTypeFromHash = function(hashId) {
      var type = false;
      Object.keys(pricingSvc.hashTypes).forEach(function(e) {
        if (pricingSvc.hashTypes[e] == hashId) {
          type = e;
        }
      });

      return type;
    };

    $scope.objLength = function(what) {
      if (typeof what == "undefined") { 
        return 0;
      }

      return Object.keys(what).length;
    };

    $scope.populateCampaignDetails = function(campaign) {
      $scope.getManifest(campaign);
      campaigns = { totals: { recovered_hashes: 0 }};
      campaigns["self:campaigns:".concat(campaign)] = { nodes: {}, events: {}, base: {}};

      $scope.$parent.npkDB.select('self:campaigns:' + campaign, 'Campaigns').then((data) => {
        Object.keys(data).forEach(function(e) {
          campaigns[e].base = data[e];

          // Calculate total price across all fleet attempts (for resumed campaigns)
          const accumulatedPrice = parseFloat(campaigns[e].base.accumulatedPrice) || 0;
          // Fix: Check if currentFleetPrice property exists to avoid treating 0 as falsy
          // parseFloat first, then default to 0 if NaN (handles null/undefined/non-numeric)
          const currentFleetPrice = campaigns[e].base.hasOwnProperty('currentFleetPrice')
            ? (parseFloat(campaigns[e].base.currentFleetPrice) || 0)
            : (parseFloat(campaigns[e].base.price) || 0);
          campaigns[e].base.totalPrice = accumulatedPrice + currentFleetPrice;

          // Use originalStartTime for time calculations (handles multiple resumes)
          // Parse as integers since DynamoDB returns strings
          campaigns[e].base.effectiveStartTime = parseInt(campaigns[e].base.originalStartTime || campaigns[e].base.startTime);
          campaigns[e].base.durationSeconds = parseInt(campaigns[e].base.durationSeconds);
          campaigns[e].base.startTime = parseInt(campaigns[e].base.startTime);
          campaigns[e].base.targetPrice = parseFloat(campaigns[e].base.targetPrice);

          if (!Array.isArray(campaigns?.[e]?.base?.spotRequestHistory)) {
            return false;
          }

          campaigns[e].base.spotRequestHistory.forEach(function(h) {
            if (h.EventInformation.EventSubType == "launched" || h.EventInformation.EventSubType == "terminated") {
              h.EventInformation.EventDescription = JSON.parse(h.EventInformation.EventDescription);
            }
          })

          // Parse all previous fleets (supports multiple resume attempts)
          if (Array.isArray(campaigns?.[e]?.base?.previousFleets)) {
            campaigns[e].base.previousFleets.forEach(function(fleet) {
              // Unmarshall DynamoDB-marshalled nested data if present.
              // Data may arrive in several forms depending on which version of
              // execute_campaign archived the fleet:
              //   (a) Already a plain object/array (fully unmarshalled by npkDB.select)
              //   (b) Single-marshalled: {M: {...}} / {L: [...]} (current execute_campaign
              //       copies already-marshalled attrs into the fleet, so top-level
              //       unmarshall leaves one layer of DynamoDB typing)
              //   (c) Double-marshalled: marshall() was called on data that was already
              //       marshalled (older execute_campaign.orig path)
              //   (d) null/undefined/missing — fleet may lack history or status
              try {
                if (fleet.spotRequestStatus) {
                  // Case (b): single-marshalled map — has .M key with object value
                  if (fleet.spotRequestStatus.M && typeof fleet.spotRequestStatus.M === 'object' && !fleet.spotRequestStatus.M.M) {
                    console.debug('[cmCtrl] Unmarshalling single-marshalled spotRequestStatus for fleet #' + fleet.attemptNumber);
                    fleet.spotRequestStatus = AWS.DynamoDB.Converter.output(fleet.spotRequestStatus);
                  }
                  // Case (c): double-marshalled — .M itself contains another .M layer
                  else if (fleet.spotRequestStatus.M && fleet.spotRequestStatus.M.M) {
                    console.debug('[cmCtrl] Unmarshalling double-marshalled spotRequestStatus for fleet #' + fleet.attemptNumber);
                    fleet.spotRequestStatus = AWS.DynamoDB.Converter.output(fleet.spotRequestStatus);
                    // Unwrap each value if still marshalled
                    Object.keys(fleet.spotRequestStatus).forEach(function(key) {
                      if (fleet.spotRequestStatus[key] && fleet.spotRequestStatus[key].M) {
                        fleet.spotRequestStatus[key] = AWS.DynamoDB.Converter.output(fleet.spotRequestStatus[key]);
                      }
                    });
                  }
                  // Case (a): already a plain object — no action needed
                }
              } catch (ex) {
                console.error('[cmCtrl] Error unmarshalling spotRequestStatus for fleet #' + fleet.attemptNumber + ':', ex, fleet.spotRequestStatus);
              }

              try {
                if (fleet.spotRequestHistory) {
                  // Case (b): single-marshalled list — has .L key with array value
                  if (Array.isArray(fleet.spotRequestHistory.L)) {
                    console.debug('[cmCtrl] Unmarshalling single-marshalled spotRequestHistory for fleet #' + fleet.attemptNumber);
                    fleet.spotRequestHistory = AWS.DynamoDB.Converter.output(fleet.spotRequestHistory);
                  }
                  // Case (a): already a plain array — no action needed
                  // Case (d): null/undefined handled by outer if
                }
              } catch (ex) {
                console.error('[cmCtrl] Error unmarshalling spotRequestHistory for fleet #' + fleet.attemptNumber + ':', ex, fleet.spotRequestHistory);
                fleet.spotRequestHistory = []; // Fallback to empty so template doesn't break
              }

              // Parse each fleet's spot request history
              if (Array.isArray(fleet?.spotRequestHistory)) {
                fleet.spotRequestHistory.forEach(function(h) {
                  if (h.EventInformation && (h.EventInformation.EventSubType == "launched" || h.EventInformation.EventSubType == "terminated")) {
                    // Only parse if it's a string (not already parsed from a previous load)
                    if (typeof h.EventInformation.EventDescription === 'string') {
                      try {
                        h.EventInformation.EventDescription = JSON.parse(h.EventInformation.EventDescription);
                      } catch (ex) {
                        console.debug('[cmCtrl] Could not parse EventDescription for fleet #' + fleet.attemptNumber + ':', ex.message);
                      }
                    }
                  }
                })
              }
            })
          } else if (campaigns?.[e]?.base?.previousSpotRequestHistory || campaigns?.[e]?.base?.previousSpotFleetId) {
            // Backward compatibility: convert old single-fleet format to new array format.
            // This handles campaigns that were resumed before the multi-fleet previousFleets
            // array was introduced, where data was stored as flat previousSpotRequest* fields.
            var prevHistory = campaigns[e].base.previousSpotRequestHistory;
            var prevStatus = campaigns[e].base.previousSpotRequestStatus;

            // Unmarshall if still in DynamoDB typed format
            if (prevHistory && !Array.isArray(prevHistory) && prevHistory.L) {
              console.debug('[cmCtrl] Unmarshalling legacy previousSpotRequestHistory');
              prevHistory = AWS.DynamoDB.Converter.output(prevHistory);
            }
            if (prevStatus && !Array.isArray(prevStatus) && prevStatus.M) {
              console.debug('[cmCtrl] Unmarshalling legacy previousSpotRequestStatus');
              prevStatus = AWS.DynamoDB.Converter.output(prevStatus);
            }

            campaigns[e].base.previousFleets = [{
              spotFleetRequestId: campaigns[e].base.previousSpotFleetId,
              spotRequestHistory: prevHistory || [],
              spotRequestStatus: prevStatus || {},
              attemptNumber: 1,
              terminatedAt: Math.floor(Date.now() / 1000)
            }];

            // Parse the converted history (safely — may be empty or malformed)
            if (Array.isArray(campaigns[e].base.previousFleets[0].spotRequestHistory)) {
              campaigns[e].base.previousFleets[0].spotRequestHistory.forEach(function(h) {
                if (h.EventInformation && (h.EventInformation.EventSubType == "launched" || h.EventInformation.EventSubType == "terminated")) {
                  try {
                    if (typeof h.EventInformation.EventDescription === 'string') {
                      h.EventInformation.EventDescription = JSON.parse(h.EventInformation.EventDescription);
                    }
                  } catch (ex) {
                    console.debug('[cmCtrl] Could not parse legacy EventDescription:', ex.message);
                  }
                }
              })
            }
          }
        });
      });

      var promises = []
      promises.push($scope.$parent.npkDB.select('self:' + campaign + ':nodes:', 'Campaigns'));
      promises.push($scope.$parent.npkDB.select('self:' + campaign + ':events:', 'Campaigns'));

      Promise.all(promises).then((data) => {
          Object.keys(data).forEach(function(i) {
          Object.keys(data[i]).forEach(function(e) {
            keys = e.split(':');

            var campaign_id = "self:campaigns:".concat(keys[1]);

            if (typeof campaigns[campaign_id][keys[2]][keys[3]] == "undefined") {
              campaigns[campaign_id][keys[2]][keys[3]] = {recovered_hashes: 0};
            }

            switch (keys[2]) {
              case 'nodes':
                campaigns[campaign_id].nodes[keys[3]][keys[4].toString()] = data[i][e];

                if (parseInt(data[i][e].recoveredHashes) > 0 && typeof campaigns[campaign_id].nodes[keys[3]].firstRecovery == "undefined") {
                  campaigns[campaign_id].nodes[keys[3]].firstRecovery = keys[4];
                  $scope.firstRecovery = keys[4]; // Super lazy
                }

                if (parseInt(data[i][e].recoveredHashes) > campaigns[campaign_id].nodes[keys[3]].recovered_hashes) {
                  campaigns[campaign_id].nodes[keys[3]].recovered_hashes = parseInt(data[i][e].recoveredHashes);
                }

                if (data[i][e].status == "COMPLETED" || data[i][e].status == "ERROR") {
                  campaigns[campaign_id].nodes[keys[3]].finished = keys[4];
                }
              break;

              case 'events':
                campaigns[campaign_id].events[keys[3]][keys[4].toString()] = data[i][e];
              break;
            }
          });
        });

        campaigns.totals.recovered_hashes = 0;
        Object.keys(campaigns).forEach(function(campaign_id) {
          if (typeof campaigns[campaign_id].nodes == "undefined") {
            return false;
          }

          campaigns[campaign_id].recovered_hashes = 0;
          Object.keys(campaigns[campaign_id].nodes).forEach(function(e) {

            var timedKeys = $scope.timedKeys(Object.keys(campaigns[campaign_id].nodes[e]));
            var first = timedKeys.slice(0, 1)[0];
            var last  = timedKeys.slice(-1)[0];

            $scope.first = first; //this is lazy.
            $scope.last = last; //this is lazy.
            campaigns[campaign_id].nodes[e].last = last;
            campaigns[campaign_id].nodes[e].first = first;
            campaigns[campaign_id].nodes[e].latest = campaigns[campaign_id].nodes[e][last];

            if (typeof campaigns[campaign_id].nodes[e].firstRecovery == "undefined") {
              campaigns[campaign_id].nodes[e].firstRecovery = last;
              $scope.firstRecovery = last;  // Super lazy
            }

            if (campaigns[campaign_id].recovered_hashes < parseInt(campaigns[campaign_id].nodes[e].recovered_hashes)) {
              campaigns[campaign_id].recovered_hashes = parseInt(campaigns[campaign_id].nodes[e].recovered_hashes);
            }
          });

          campaigns.totals.recovered_hashes += campaigns[campaign_id].recovered_hashes;
        });

        $scope.data = campaigns["self:campaigns:".concat(campaign)];

        // Pre-calculate values to avoid recalculation in template
        if ($scope.data && $scope.data.base) {
          $scope.data.base.calculatedPrice = $scope.getCampaignPrice($scope.data.base);
          $scope.data.base.pricePercentage = ($scope.data.base.calculatedPrice / $scope.data.base.targetPrice) * 100;
        }

        console.log($scope.data);

        $scope.campaigns_loaded = true;
        $scope.$evalAsync();

        return $scope.campaigns;

      }).catch((e) => {
        console.trace(e);
        console.error("Error loading campaign details:", e);
        $scope.campaigns_loaded = true;
        $scope.$evalAsync();
        throw Error(e);
      });
    }

    $scope.timedKeys = function(list) {
      var newlist = [];
      list.forEach(function(e) {
        if (/^\d+$/.test(e)) {
          newlist.push(e);
        }
      });

      return newlist;
    };

    $scope.getCampaignList = function() {
      $scope.campaigns_loaded = false;
      $scope.$parent.npkDB.select('self:campaigns:', 'Campaigns').then((data) => {
        $scope.campaigns = {};

        Object.keys(data).forEach(function(i) {
          $scope.campaigns[i.split(':')[2]] = data[i];
        })

        $scope.campaigns_loaded = true;
        $scope.$evalAsync();
      });
    }

    $scope.getManifest = function(campaign) {
      
      $scope.$parent.npkDB.getObject(USERDATA_BUCKET.name, "self/campaigns/" + campaign + "/manifest.json", USERDATA_BUCKET.region).then((data) => {
        try {
          $scope.manifest = JSON.parse(data.Body.toString('ascii'));
        } catch (e) {
          $scope.manifest = false;
          console.log('Unable to parse manifest');
          return false;
        }

        $scope.manifest.hashFileExpires = $scope.manifest.hashFileUrl.split('&')[1].split('=')[1];

        var instance = $scope.manifest.instanceType.split('.');
        $scope.manifest.instanceGeneration = instance[0].toUpperCase();
        $scope.manifest.instanceSize = instance[1];

        console.log($scope.manifest);
        $scope.$evalAsync();

      }, (e) => {
        $scope.manifest = false;
        $scope.$evalAsync();
        console.log('Error retrieving campaign manifest: ' + e)
      });
    }

    $scope.onReady = function() {
      $scope.$parent.startApp();

      $scope.getCampaignList();

      if ($routeParams.campaignId) {
        $scope.selected_campaign = $routeParams.campaignId;
        $scope.populateCampaignDetails($scope.selected_campaign);
      }
    };

    $scope.$on('$routeChangeSuccess', function() {
       
      $scope.onReady();
    });
  }])
  .controller('sCtrl', ['$scope', '$routeParams', '$location', '$timeout', 'npkDB', function($scope, $routeParams, $location, $timeout, npkDB) {

    $scope.availableSettings = {
      admin: {
        // "favoriteHashTypes": "array"
        "benchmarkHashModes": "array",
        "benchmarkWordlistModes": "array"
      },
      self: {
        // "favoriteHashTypes": "array",
        "notificationsRead": "number"
      },
    };

    $scope.updateSetting = function(user, setting, value) {
      
      if (!$scope.availableSettings[user].hasOwnProperty(setting)) {
        return Promise.reject("Specified setting is not known");
      }

      switch ($scope.availableSettings[user][setting]) {
        case "array":
          try {
            value = JSON.parse(value)
          } catch (e) {
            return Promise.reject(e);
          }

          if (!Array.isArray(value)) {
            return Promise.reject("Setting requires array value.");
          }
        break;

        case "number":
          if (value / 1 != value) {
            return Promise.reject("Setting requires numeric value");
          }
        break;
      }

      return npkDB.putSetting(user + ':setting:' + setting, value).then((data) => {
        $scope.$parent.settings[user][setting] = value;

        if (setting == "favoriteHashTypes") {
          $scope.$parent.settings.favoriteHashTypes = [].concat($scope.settings.self.favoriteHashTypes).concat($scope.settings.admin.favoriteHashTypes);
        }

        $scope.$evalAsync();
        return Promise.resolve(data);
      }, (e) => {
        console.log(e);
        return Promise.reject(e);
      });
    };

    $scope.waitForSettings = function() {
      if (Object.keys($scope.$parent.settings).length == 0) {
        $timeout(function() {
          $scope.waitForSettings();
        }, 20);
      } else {
        if (!$scope.$$phase) {
          $scope.$evalAsync();
        }

        $timeout(function() {
          $('[data-toggle="tooltip"]').tooltip();
        });
      }
    };

    $scope.$watch('editSetting', function () {
      if ($scope.editType != "" && $scope.editSetting != "") {
        if ($scope.$parent.settings[$scope.editType].hasOwnProperty([$scope.editSetting])) {
          $scope.editModel = JSON.stringify($scope.$parent.settings[$scope.editType][$scope.editSetting]);
        } else {
          $scope.editModel = "";
        }
      } else {
        $scope.editModel = "";
      }
    });

    $scope.$watch('editType', function () {
      if ($scope.editType != "" && $scope.editSetting != "") {
        if ($scope.$parent.settings[$scope.editType].hasOwnProperty([$scope.editSetting])) {
          $scope.editModel = JSON.stringify($scope.$parent.settings[$scope.editType][$scope.editSetting]);
        } else {
          $scope.editSetting = "";
          $scope.editModel = "";
        }
      } else {
        $scope.editModel = "";
      }
    });

    $scope.editMessages = [];
    $scope.editType = "";
    $scope.editSetting = "";
    $scope.editModel = "";
    $scope.openEditSettingModal = function(type, setting) {
      $scope.editType = type;
      $scope.editSetting = setting;

      $('#editUserSettingModal').modal('show');
    }

    $scope.saveEdits = function() {
      return $scope.updateSetting($scope.editType, $scope.editSetting, $scope.editModel).then((data) => {
        $('#editUserSettingModal').modal('hide');
      }, (e) => {
        $scope.editMessages = [e.toString().replace("  ", "").replace("\n", "")];
        $scope.$evalAsync();
      });
    }

    $scope.onReady = function() {
      $scope.$parent.startApp();
      $scope.waitForSettings();
    };

    $scope.$on('$routeChangeSuccess', function() {
      $scope.onReady();
    });
  }])
  .controller('uaCtrl', ['$scope', '$routeParams', '$location', '$timeout', 'userSvc', function($scope, $routeParams, $location, $timeout, userSvc) {

    $scope.users = [];

    $scope.raiseAlert = function(message) {
      console.log(message);
    }

    $scope.createUser = function(element, email, isAdmin) {
      $(element).removeClass('btn-success').addClass('btn-secondary').innerText = "...";
      userSvc.createUser(email, isAdmin).then((data) => {
        $(element).removeClass('btn-secondary').addClass('btn-success').innerText = "Save";
        $('#newUserModal').modal('hide');

        return Promise.resolve();
      }, (e) => {
        $(element).removeClass('btn-secondary').addClass('btn-success').innerText = "Save";
        $scope.modalMessages = [e];

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.getAuthEvents = function(user) {
      userSvc.getUserAuthEvents(user.Username).then((data) => {
        user.authEvents = data.AuthEvents;

        if (!$scope.$$phase) {
          $scope.$evalAsync();
        }        
      });
    };

    $scope.promoteUser = function (element, user) {
      $(element).removeClass('btn-outline-success').addClass('btn-outline-secondary');

      userSvc.makeUserAdmin(user).then((data) => {
        $(element).removeClass('btn-outline-secondary').addClass('btn-outline-success');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.demoteUser = function (element, user) {
      $(element).removeClass('btn-outline-warning').addClass('btn-outline-secondary');

      userSvc.makeUserLimited(user).then((data) => {
        $(element).removeClass('btn-outline-secondary').addClass('btn-outline-warning');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.resetUserPassword = function (element, user) {
      $(element).removeClass('btn-outline-secondary').addClass('btn-secondary');

      userSvc.resetUserPassword(user).then((data) => {
        $(element).removeClass('btn-secondary').addClass('btn-outline-secondary');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.forceResetUserPassword = function (element, user) {
      $(element).removeClass('btn-success').addClass('btn-secondary').innerText = "...";
      userSvc.forceResetUser(user.email).then((data) => {
        $(element).removeClass('btn-secondary').addClass('btn-success').innerText = "Save";
        $('#newUserModal').modal('hide');

        return Promise.resolve();
      }, (e) => {
        $(element).removeClass('btn-secondary').addClass('btn-success').innerText = "Save";
        $scope.modalMessages = [e];

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.deleteUser = function (element, user) {
      $(element).removeClass('btn-outline-primary').addClass('btn-outline-secondary');

      userSvc.deleteUser(user).then((data) => {
        $(element).removeClass('btn-outline-secondary').addClass('btn-outline-primary');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.disableUser = function (element, user) {
      $(element).removeClass('btn-outline-secondary').addClass('btn-secondary');

      userSvc.disableUser(user).then((data) => {
        $(element).removeClass('btn-secondary').addClass('btn-outline-secondary');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.enableUser = function (element, user) {
      $(element).removeClass('btn-outline-primary').addClass('btn-outline-secondary');

      userSvc.enableUser(user).then((data) => {
        $(element).removeClass('btn-outline-secondary').addClass('btn-outline-primary');

        return Promise.resolve();
      }, (e) => {
        $scope.raiseAlert(e);

        return Promise.resolve();
      }).then(() => {
        $scope.loadUsers();
      });
    };

    $scope.loadUsers = function() {
      userSvc.listUsers().then((data) => {
        $scope.users = userSvc.users;

        if (!$scope.$$phase) {
          $scope.$evalAsync();
        }

        $('.arrow').hide();
        $('.tooltip-inner').hide();
        $timeout(function() {
          $('[data-toggle="tooltip"]').tooltip();
        });
      });
    }

    $scope.newUserEmail = "";
    $scope.newUserIsAdmin = false;
    $scope.openNewUserModal = function() {
      $('#newUserModal').modal('show');
    };
    
    $scope.onReady = function() {
      $scope.$parent.startApp();
      $scope.loadUsers();
    };

    $scope.$on('$routeChangeSuccess', function() {
      $scope.onReady();
    });
  }])
  .controller('evCtrl', ['$scope', '$routeParams', '$location', '$timeout', 'userSvc', 'npkDB', function($scope, $routeParams, $location, $timeout, userSvc, npkDB) {

    $scope.events = [];
    $scope.loadEvents = function() {
      Promise.all([
        npkDB.selectEvents('CampaignStarted'),
        npkDB.selectEvents('NodeFinished')
      ]).then((data) => {
        $scope.events = [];

        data.forEach(function(t) {
          t.forEach(function(e) {
            $scope.events.push(e);
          });
        });

        if (!$scope.$$phase) {
          $scope.$evalAsync();
        }

        $('.arrow').hide();
        $('.tooltip-inner').hide();
        $timeout(function() {
          $('[data-toggle="tooltip"]').tooltip();
        });

      }, (e) => {
        console.log(e);
      })
    }

    // this is useless because of https://github.com/aws-amplify/amplify-js/issues/54
    /* $scope.users = [];
    $scope.userMap = {};
    $scope.loadUsers = function() {
      userSvc.listUsers().then((data) => {
        $scope.users = userSvc.users;

        $scope.userMap = {};
        $scope.users.forEach(function(e) {
          $scope.userMap[e.Username] = e.email;
        });

        console.log($scope.users)

        if (!$scope.$$phase) {
          $scope.$evalAsync();
        }
      });
    }*/
    
    $scope.onReady = function() {
      $scope.$parent.startApp();
      // $scope.loadUsers();
      $scope.loadEvents();
    };

    $scope.$on('$routeChangeSuccess', function() {
      $scope.onReady();
    });
  }])
  .controller('dmCtrl', ['$scope', '$timeout', '$routeParams', '$location', 'DICTIONARY_BUCKET', function($scope, $timeout, $routeParams, $location, DICTIONARY_BUCKET) {

    $scope.files = {};
    $scope.basePath = "";
    $scope.pathTree = {};
    $scope.files_loading = true;
    $scope.knownMetadata = {};
    $scope.populateFiles = function() {
      $scope.$parent.npkDB.listBucketContents(DICTIONARY_BUCKET.name, "", DICTIONARY_BUCKET.region).then((data) => {
        $scope.files = {};
        Object.keys(data.Contents).forEach(function (e) {
          $scope.files[data.Contents[e].Key] = data.Contents[e];
          $scope.files[data.Contents[e].Key].metadata = {};
          $scope.retrieveS3Metadata(DICTIONARY_BUCKET.name, data.Contents[e].Key, DICTIONARY_BUCKET.region).then((metadata) => {
            console.log(metadata);
            $scope.files[data.Contents[e].Key].metadata = metadata;
            $scope.$evalAsync();
          });
        });

        $scope.pathTree = $scope.getPathTree(Object.keys($scope.files));

        $scope.files_loading = false;
        $scope.$evalAsync();
      });
    }

    $scope.retrieveS3Metadata = function(bucket, key, region) {

      bucket = (bucket == "self") ? USERDATA_BUCKET.name : bucket;
      bucket = (bucket == "dict") ? DICTIONARY_BUCKET.name : bucket;

      if (typeof $scope.knownMetadata[bucket + ":" + key] != "undefined") {
        return new Promise((success, failure) => {
          success($scope.knownMetadata[bucket + ":" + key]);
        });
      }

      $scope.retrievingMetadata++;

      return new Promise((success, failure) => {
        $scope.$parent.npkDB.headObject(bucket, key, region).then((data) => {
          $scope.knownMetadata[bucket + ":" + key] = data.Metadata;

          $scope.retrievingMetadata--;

          return success(data.Metadata);
        });
      });
    }

    $scope.large_file_uploading = false;
    $scope.largeFileSubmit = function() {
      $scope.large_file_uploading = true;

      var filename = $('#largeFileInput').val().split('\\').slice(-1)[0];
      var key = `to_process/${$scope.type}/${filename}`;
      $scope.watchForFile(key);
    }

    $scope.delay = function(t, v) {
       return new Promise(function(resolve) { 
           setTimeout(resolve.bind(null, v), t)
       });
    }

    $scope.watchToProcess = function() {
      if (!!$scope.pathTree.to_process) {
        $scope.populateFiles();
      }

      $scope.delay(3000).then(() => $scope.watchToProcess());
    }

    $scope.watchToProcess();

    $scope.watchForFile = function(key) {
      return new Promise((success, failure) => {
        if (Object.keys($scope.files).indexOf(key) < 0) {
          $scope.populateFiles();

          return $scope.delay(1000).then(() => $scope.watchForFile(key));
        }

        $scope.large_file_uploading = false;
        $scope.$evalAsync();

        return success(true);
      });
    }

    $scope.generatePresignedPost = function() {

      var s3 = new AWS.S3({ region: DICTIONARY_BUCKET.region });
      var filename = $('#largeFileInput').val()?.split('\\')?.slice(-1)?.[0];

      if (!filename || !$scope.type) {
        return false;
      }

      var key = `to_process/${$scope.type}/${filename}`;

      s3.createPresignedPost({
        Bucket: DICTIONARY_BUCKET.name,
        Fields: {
          key: key
        },
        ContentType: "text/plain"
      }, (err, data) => {
        $('form#largeFile').attr('action', data.url);

        $('div#s3HiddenElems').empty();

        data.fields['key'] = key;
        Object.keys(data.fields).forEach((key) => {
          $('div#s3HiddenElems').append(`<input type="hidden" name="${key}" value="${data.fields[key]}" />`);
        });
        console.log(data);
      });
    }

    $scope.upload_ready = true;
    $scope.uploading_hashes = false;
    $scope.uploadProgress = 0;
    $scope.upload_finished = false;

    $scope.uploadFile = function(type) {
      var reader = new FileReader();
      var file = $(`#${type}file`)[0].files[0];

      if (!file) {
        return false;
      }

      $scope.upload_ready = false;
      $scope.uploading_hashes = true;
      $scope.$evalAsync();

      const btnToHide = (type == "wordlist") ? "#rulesupload" : "#wordlistupload";
      $(btnToHide).hide();

      var uploader = new AWS.S3.ManagedUpload({
        params: {Bucket: DICTIONARY_BUCKET.name, Key: `to_process/${type}/${file.name}`, Body: file.slice(0, file.length), ContentType: file.type}
      })
      .on('httpUploadProgress', function(evt) {
        $scope.uploadProgress = Math.floor(evt.loaded / file.size * 100);
        $scope.$evalAsync();
      })
      .send(function(err, result) {
        if (err) {
          console.log("Upload failed. " + err);
          return false;
        }

        console.log("Success");
        $scope.uploading_hashes = false;
        $scope.upload_finished = true;
        $scope.uploadedFile = file.name;
        $scope.populateFiles();

        $timeout(() => {
          $(btnToHide).show();
          $scope.upload_finished = false;
          $scope.upload_ready = true;
        }, 3000);

      });
    };

    $scope.type = undefined;

    $scope.objLength = function(what) {
      if (typeof what == "undefined") { 
        return 0;
      }

      return Object.keys(what).length;
    };

    $scope.olderThan = function (date, seconds) {
      return (date.getTime() < Date.now() - (seconds * 1000));
    };

    $scope.deleteS3Item = function(key) {
      console.log(key);
      $scope.$parent.npkDB.s3.deleteObject({
        Bucket: DICTIONARY_BUCKET.name,
        Key: key
      }, function(err, data) {
        if (err) {
          console.log(err);
        } else {
          delete $scope.files[key];
          $scope.populateFiles();
          $scope.$evalAsync();
        }
      });
    };

    $scope.getPathTree = function(paths) {
      var pathTree = {};
      paths.forEach(path => {
        var levels = path.split("/");
        var file = levels.pop();

        levels.reduce((prev, lvl, i) => {
          if (levels.length - i - 1) {
            return prev[lvl] = prev[lvl] || {};
          } else {
            var tmp = (prev[lvl] || {});
            tmp[file] = path;
            return prev[lvl] = tmp;
          } 
        }, pathTree);
      });

      return pathTree;
    }

    $scope.typeOf = function(what) {
      return typeof what;
    }

    $scope.signedUrlOf = function(file) {
      return $scope.$parent.npkDB.getSignedUrl('getObject', {
        Bucket: DICTIONARY_BUCKET.name,
        Key: file,
        ResponseContentType: "text/plain"
      });
    }

    $scope.onReady = function() {
      $scope.$parent.startApp();

      if (!!$routeParams.basePath) {
        $scope.basePath = $routeParams.basePath;
        console.log($scope.basePath);
      }

      $scope.populateFiles();
    };

    $scope.$on('$routeChangeSuccess', function() {
       
       $scope.onReady();
    });
  }]).controller('htCtrl', ['$scope', '$timeout', '$routeParams', '$location', 'DICTIONARY_BUCKET', 'pricingSvc', 'QUOTAS', 'FAMILYREGIONS', 'REGIONS', 'APIGATEWAY_URL', 'USERDATA_BUCKET', function($scope, $timeout, $routeParams, $location, DICTIONARY_BUCKET, pricingSvc, QUOTAS, FAMILYREGIONS, REGIONS, APIGATEWAY_URL, USERDATA_BUCKET) {

    $scope.loading = false;
    $scope.quotas = QUOTAS;
    $scope.families = pricingSvc.families;
    $scope.familyregions = FAMILYREGIONS;
    $scope.all_regions = REGIONS;

    // ---- Admin-only GPU benchmark control (IAM-gated server side; ng-show is cosmetic) ----
    $scope.benchmarkTypes = [];
    $scope.benchmarkRegion = '';
    $scope.benchmarkConfirming = false;
    $scope.benchmarkStopConfirming = false;
    $scope.benchmarkBusy = false;
    $scope.benchmarkRun = null;
    $scope.benchmarkError = null;
    $scope.benchmarkMisses = [];
    $scope.benchmarkLaunchSummary = null;
    var benchmarkPollTimer = null;
    var benchmarkPollActive = false;
    var benchmarkLeaving = false; // set on navigation so an in-flight response cannot re-arm polling
    var BENCHMARK_POLL_MS = 15000;
    // Terminal states stop polling; unknown states keep polling (bounded by route change).
    var BENCHMARK_TERMINAL = ['idle', 'failed', 'stale', 'stopped', 'complete', 'completed', 'results-in', 'done'];

    function buildBenchmarkTypes() {
      var previous = {};
      $scope.benchmarkTypes.forEach(function(t) { previous[t.type] = t; });
      var list = [];
      var fams = pricingSvc.families || {};
      Object.keys(fams).forEach(function(familyKey) {
        var fam = fams[familyKey] || {};
        Object.keys(fam.instances || {}).forEach(function(instanceType) {
          var hasSpeeds = !!(fam.speeds && fam.speeds[instanceType]);
          var prev = previous[instanceType];
          list.push({
            type: instanceType,
            familyKey: familyKey,
            hasSpeeds: hasSpeeds,
            checked: prev ? prev.checked : !hasSpeeds,
            region: prev ? prev.region : undefined,
            cheapestRegion: prev ? prev.cheapestRegion : undefined,
            pricePerHr: prev ? prev.pricePerHr : undefined,
            overridden: prev ? !!prev.overridden : false
          });
        });
      });
      $scope.benchmarkTypes = list;
      list.forEach(ensureBenchmarkPrice);
    }

    // Lazily resolve the cheapest region/price for a SELECTED type only.
    function ensureBenchmarkPrice(t) {
      if (!t.checked || t.priceLoading || t.cheapestRegion !== undefined) { return; }
      t.priceLoading = true;
      var done = function() { t.priceLoading = false; };
      pricingSvc.getSpotPriceHistory(t.type).then(function(data) {
        $scope.$evalAsync(function() {
          done();
          if (!data || !data.cheapestRegion) { return; }
          if (!t.overridden) { t.pricePerHr = data.price; } // an override owns pricePerHr (set by repriceBenchmarkType)
          t.cheapestPrice = data.price;
          t.cheapestRegion = String(data.cheapestRegion).replace(/[a-z]$/, ''); // AZ -> region
          if (!t.overridden) { t.region = t.cheapestRegion; }
        });
      }, function() {
        $scope.$evalAsync(done); // price lookup failed: leave fields undefined
      });
    }

    $scope.onBenchmarkToggle = function(t) { ensureBenchmarkPrice(t); };

    $scope.selectAllBenchmarks = function() {
      $scope.benchmarkTypes.forEach(function(t) { t.checked = true; ensureBenchmarkPrice(t); });
    };

    $scope.unselectAllBenchmarks = function() {
      $scope.benchmarkTypes.forEach(function(t) { t.checked = false; });
    };

    $scope.resetBenchmarkSelection = function() {
      $scope.benchmarkTypes.forEach(function(t) { t.checked = !t.hasSpeeds; ensureBenchmarkPrice(t); });
    };

    // Re-price a type for the region actually chosen (pricePerHr must match t.region).
    function repriceBenchmarkType(t, region) {
      if (region === t.cheapestRegion && t.cheapestPrice !== undefined) {
        t.pricePerHr = t.cheapestPrice; // back on the cheapest region: known price
        t.priceLoading = false; // any in-flight per-region response is dropped by its region guard
        return;
      }
      t.pricePerHr = undefined; // stale until the per-region price arrives; counted as unpriced
      t.priceLoading = true;
      // getSpotPriceHistory(type, forceRegion) overwrites the shared cheapest-region
      // cache (pricingSvc.spotPrice[type]); save and restore it so other callers are unaffected.
      var cached = pricingSvc.spotPrice ? pricingSvc.spotPrice[t.type] : undefined;
      var restore = function() {
        if (pricingSvc.spotPrice) {
          if (cached === undefined) { delete pricingSvc.spotPrice[t.type]; } else { pricingSvc.spotPrice[t.type] = cached; }
        }
      };
      pricingSvc.getSpotPriceHistory(t.type, region).then(function(data) {
        restore();
        $scope.$evalAsync(function() {
          if (t.region !== region) { return; } // user changed region again; ignore stale response
          t.priceLoading = false;
          t.pricePerHr = (data && !(data instanceof Error) && data.price > 0) ? data.price : undefined;
        });
      }, function() {
        restore();
        $scope.$evalAsync(function() { if (t.region === region) { t.priceLoading = false; } });
      });
    }

    $scope.setBenchmarkRegion = function(t, region) {
      t.region = region;
      t.overridden = true;
      repriceBenchmarkType(t, region);
    };

    $scope.useCheapestForAll = function() {
      $scope.benchmarkTypes.forEach(function(t) {
        t.overridden = false;
        if (t.cheapestRegion) { t.region = t.cheapestRegion; repriceBenchmarkType(t, t.region); }
      });
    };

    function benchmarkErrorText(data) {
      var msg = (data && data.responseText) || (data && data.statusText) || 'Request failed';
      try {
        var parsed = JSON.parse(msg);
        msg = (typeof parsed === 'string') ? parsed : (parsed.message || parsed.error || JSON.stringify(parsed));
      } catch (e) {}
      return msg;
    }

    function signedBenchmarkCall(method, path, bodyObj) {
      var params = {
        method: method,
        url: 'https://' + APIGATEWAY_URL + path,
        headers: {}
      };
      if (bodyObj !== undefined) {
        params.body = JSON.stringify(bodyObj);
      }
      return $.ajax($scope.$parent.cognitoSvc.signAPIRequest(params));
    }

    $scope.selectedBenchmarkTypes = function() {
      return $scope.benchmarkTypes.filter(function(t) { return t.checked; }).map(function(t) { return t.type; });
    };

    // Tunable estimate/budget constants (advisory; the backend enforces the real caps).
    var TYPICAL_RUN_MINUTES = 45;      // typical benchmark run length used for the estimate
    var CEILING_RUN_MINUTES = 350;     // worst-case run length shown as "up to $X"
    var DEFAULT_TOTAL_CAP = 30;        // default total spend cap (USD) per run
    var DEFAULT_PER_INSTANCE_CAP = 5;  // default per-instance spend cap (USD)
    $scope.benchmarkTotalCap = DEFAULT_TOTAL_CAP;
    $scope.benchmarkPerInstanceCap = DEFAULT_PER_INSTANCE_CAP;

    // Empty/invalid number input yields null/NaN: fall back to the default.
    function capOrDefault(v, dflt) {
      var n = Number(v);
      return (v === null || v === undefined || v === '' || !isFinite(n)) ? dflt : n;
    }

    function money(n) { return Math.round(n * 100) / 100; }

    // Display-only mirror of the backend cheapest-first admission control.
    // Memoized on its inputs so ng-repeat over the result does not re-digest forever.
    // NOTE: total cap is an ADMISSION gate on a ~45-min estimate, not a hard spend ceiling.
    // Each instance is bounded by the per-instance cap two ways: the launcher clamps the fleet
    // lifetime (ValidUntil) to ~ perInstanceCap/rate, and spot_monitor terminates on the MaxCost
    // tag. Worst-case actual total ~= launched count x per-instance cap.
    // The preview prices each type at the cheapest AZ while the backend prices at the max AZ,
    // so this preview is a lower bound; the server's post-launch summary is authoritative.
    var previewKey = null, previewVal = { launched: [], skipped: [], estimatedTotal: 0, selectedCount: 0 };
    $scope.benchmarkPreview = function() {
      var total = capOrDefault($scope.benchmarkTotalCap, DEFAULT_TOTAL_CAP);
      var per = capOrDefault($scope.benchmarkPerInstanceCap, DEFAULT_PER_INSTANCE_CAP);
      var sel = $scope.benchmarkTypes.filter(function(t) { return t.checked; });
      var key = JSON.stringify([total, per, sel.map(function(t) { return [t.type, t.region, t.pricePerHr]; })]);
      if (key === previewKey) { return previewVal; }
      var priced = [], skipped = [];
      sel.forEach(function(t) {
        var p = Number(t.pricePerHr);
        if (!(p > 0)) { return; } // price unknown: cannot estimate; backend decides
        priced.push({ type: t.type, region: t.region, pricePerHr: p,
          estCost: money(p * TYPICAL_RUN_MINUTES / 60),
          ceilingCost: money(p * CEILING_RUN_MINUTES / 60) });
      });
      priced.sort(function(a, b) { return a.estCost - b.estCost; });
      var launched = [], running = 0;
      priced.forEach(function(e) {
        if (!(e.estCost <= per)) { skipped.push({ type: e.type, reason: 'per-instance-cap' }); }
        else if (!(running + e.estCost <= total)) { skipped.push({ type: e.type, reason: 'total-cap' }); }
        else { launched.push(e); running += e.estCost; }
      });
      // Quota is not checked in the preview; the backend enforces it.
      previewKey = key;
      previewVal = { launched: launched, skipped: skipped, estimatedTotal: money(running),
        selectedCount: sel.length, unpriced: sel.length - priced.length };
      return previewVal;
    };

    $scope.benchmarkReasonText = function(reason) {
      return { 'per-instance-cap': 'over per-instance cap', 'total-cap': 'over total cap', 'quota': 'no quota', 'price-unavailable': 'no price available' }[reason] || reason;
    };

    $scope.benchmarkLogUrl = function() {
      var prefix = ($scope.benchmarkRun && $scope.benchmarkRun.logPrefix) || 'benchmarks/';
      return 'https://s3.console.aws.amazon.com/s3/buckets/' + USERDATA_BUCKET.name + '?prefix=' + encodeURIComponent(prefix) + '&region=' + USERDATA_BUCKET.region;
    };

    $scope.benchmarkBadgeClass = function() {
      var state = $scope.benchmarkRun && $scope.benchmarkRun.state;
      if (state === 'failed' || state === 'stale') { return 'badge-danger'; }
      if (state === 'launched') { return 'badge-warning'; }
      if (state === 'idle') { return 'badge-secondary'; }
      if (BENCHMARK_TERMINAL.indexOf(state) !== -1) { return 'badge-success'; }
      return 'badge-info';
    };

    $scope.confirmBenchmark = function() {
      $scope.benchmarkError = null;
      $scope.benchmarkLaunchSummary = null;
      var selected = $scope.selectedBenchmarkTypes();
      if (selected.length === 0) {
        $scope.benchmarkError = 'Select at least one instance type to benchmark.';
        $scope.benchmarkConfirming = false;
        return;
      }
      // Advisory per-type capacity check: score EACH selected type across all enabled
      // regions (one cheap config per type) and surface the ones that are low, naming the
      // best region each could still land in. Gate "Confirm and launch" until the scores
      // settle (or a 5s global timeout) so the warning is always visible before launch;
      // never blocks — on failure/timeout the user can proceed. Cap the fan-out at 8 types
      // to stay within AWS's ~10-config/24h limit deterministically.
      var LOW_SCORE = 3;                 // score <= this is "low capacity"
      var MAX_SCORED_TYPES = 8;          // deterministic cap on per-type scoring calls
      var SCORE_GATE_MS = 5000;          // global timeout; enabling on timeout is safe (advisory)
      var toScore = selected.slice(0, MAX_SCORED_TYPES);
      $scope.benchmarkLowTypes = [];
      $scope.benchmarkScoresLoading = true;
      $scope.benchmarkConfirming = true;

      var settled = 0;
      var done = false;
      var finish = function() {
        if (done) { return; }
        done = true;
        $scope.benchmarkScoresLoading = false;
        $scope.$applyAsync();
      };
      // Global gate: enable Confirm when every type settles OR after SCORE_GATE_MS,
      // whichever is first. A single hung score call never traps the user.
      var gate = $timeout(finish, SCORE_GATE_MS);

      toScore.forEach(function(type) {
        pricingSvc.getSpotScore(type).then(function(r) {
          // r = { best: { region, score } | null, scores: [...] }. A low best score is a
          // warning; a null best (unknown) is NOT treated as low (no false alarms).
          if (r && r.best && typeof r.best.score === 'number' && r.best.score <= LOW_SCORE) {
            $scope.benchmarkLowTypes.push({ type: type, region: r.best.region, score: r.best.score });
          }
        }).then(function() {
          settled++;
          if (settled >= toScore.length) { $timeout.cancel(gate); finish(); }
          else { $scope.$applyAsync(); }
        });
      });
    };

    $scope.cancelBenchmark = function() {
      $scope.benchmarkConfirming = false;
    };

    $scope.confirmStopBenchmark = function() {
      $scope.benchmarkStopConfirming = true;
    };
    $scope.cancelStopBenchmark = function() {
      $scope.benchmarkStopConfirming = false;
    };
    $scope.stopBenchmark = function() {
      $scope.benchmarkStopConfirming = false;
      $scope.benchmarkBusy = true;
      $scope.benchmarkError = null;
      var runId = $scope.benchmarkRun && $scope.benchmarkRun.runId;
      signedBenchmarkCall('POST', '/v1/benchmark/stop', { runId: runId }).done(function(data) {
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (e) { data = {}; }
        }
        $scope.benchmarkBusy = false;
        stopBenchmarkPolling();
        if (data.failed && data.failed.length) {
          $scope.benchmarkError = 'Stopped, but these fleets could not be cancelled (check the EC2 console): ' + data.failed.join(', ');
        }
        // Pull the now-terminal status so the panel reflects the stop.
        $scope.refreshBenchmarkStatus(false);
        $scope.$applyAsync();
      }).fail(function(data) {
        $scope.benchmarkBusy = false;
        $scope.benchmarkError = benchmarkErrorText(data);
        $scope.$applyAsync();
      });
    };

    function stopBenchmarkPolling() {
      benchmarkPollActive = false;
      if (benchmarkPollTimer) {
        $timeout.cancel(benchmarkPollTimer);
        benchmarkPollTimer = null;
      }
    }

    function scheduleBenchmarkPoll() {
      if (!benchmarkPollActive) { return; }
      benchmarkPollTimer = $timeout(function() {
        benchmarkPollTimer = null;
        if (!benchmarkPollActive) { return; }
        $scope.refreshBenchmarkStatus(true);
      }, BENCHMARK_POLL_MS);
    }

    $scope.refreshBenchmarkStatus = function(continuePolling) {
      signedBenchmarkCall('GET', '/v1/benchmark/status').done(function(data) {
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (e) { data = { state: data }; }
        }
        $scope.benchmarkRun = data;
        if (continuePolling && BENCHMARK_TERMINAL.indexOf(data && data.state) === -1) {
          benchmarkPollActive = !benchmarkLeaving;
          scheduleBenchmarkPoll();
        } else {
          stopBenchmarkPolling();
        }
        $scope.$applyAsync();
      }).fail(function(data) {
        $scope.benchmarkError = benchmarkErrorText(data);
        stopBenchmarkPolling();
        $scope.$applyAsync();
      });
    };

    $scope.launchBenchmark = function() {
      $scope.benchmarkLaunchSummary = null;
      var selected = $scope.benchmarkTypes.filter(function(t) { return t.checked; });
      if (selected.length === 0) {
        $scope.benchmarkError = 'Select at least one instance type to benchmark.';
        $scope.benchmarkConfirming = false;
        return;
      }
      var body = {
        types: selected.map(function(t) { return { type: t.type, region: t.region }; }),
        totalCap: capOrDefault($scope.benchmarkTotalCap, DEFAULT_TOTAL_CAP),
        perInstanceCap: capOrDefault($scope.benchmarkPerInstanceCap, DEFAULT_PER_INSTANCE_CAP)
      };
      // Top-level region only as a fallback for a type with no resolved region.
      if ($scope.benchmarkRegion && selected.some(function(t) { return !t.region; })) {
        body.region = $scope.benchmarkRegion;
      }

      $scope.benchmarkBusy = true;
      $scope.benchmarkError = null;
      signedBenchmarkCall('POST', '/v1/benchmark', body).done(function(data) {
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (e) { data = {}; }
        }
        $scope.benchmarkBusy = false;
        $scope.benchmarkConfirming = false;
        $scope.benchmarkLaunchSummary = data;
        var sum = data.summary || {};
        var launchedList = sum.launched || [];
        // Per-type regions come from summary.launched[]; runs may span regions.
        $scope.benchmarkRun = {
          state: 'launched', runId: data.runId,
          types: launchedList.map(function(l) { return l.type; }),
          launched: launchedList, skipped: sum.skipped || [],
          logPrefix: 'benchmarks/'
        };
        benchmarkPollActive = true;
        scheduleBenchmarkPoll();
        $scope.$applyAsync();
      }).fail(function(data) {
        $scope.benchmarkBusy = false;
        $scope.benchmarkConfirming = false;
        $scope.benchmarkError = benchmarkErrorText(data);
        $scope.$applyAsync();
      });
    };

    $scope.$on('$destroy', function() { benchmarkLeaving = true; stopBenchmarkPolling(); });
    $scope.$on('$routeChangeStart', function() { benchmarkLeaving = true; stopBenchmarkPolling(); });

    // Admin-only: campaign hash modes requested but absent from the curated
    // benchmark list, ranked by use. A failure here is non-fatal (logged only).
    function loadBenchmarkMisses() {
      var rows;
      try {
        // pricingSvc.hashTypes maps NAME -> MODE number, so reverse it for display.
        var names = {};
        Object.keys(pricingSvc.hashTypes || {}).forEach(function(name) {
          names[String(pricingSvc.hashTypes[name])] = name;
        });
        return signedBenchmarkCall('GET', '/v1/benchmark/misses').then(function(data) {
          rows = (data && data.misses) || (Array.isArray(data) ? data : []);
          $scope.benchmarkMisses = rows.map(function(m) {
            return {
              mode: m.mode,
              name: names[String(m.mode)] || ('mode ' + m.mode),
              count: m.count,
              lastSeen: m.lastSeen
            };
          }).sort(function(a, b) { return (b.count || 0) - (a.count || 0); });
          $scope.$applyAsync();
        }, function(err) {
          console.error('Unable to load benchmark misses', err);
          $scope.benchmarkMisses = [];
          $scope.$applyAsync();
        });
      } catch (e) {
        console.error('Unable to load benchmark misses', e);
        $scope.benchmarkMisses = [];
      }
    }

    // Wait for auth to finish initializing the signer before loading the catalog:
    // loadCatalog() issues a SigV4-signed GET, and cognitoSigner is null until
    // onReady resolves. Firing at controller-init races logon and throws
    // "Cannot read properties of null (reading 'sign')", leaving families empty.
    function initBenchmarkControl() {
      pricingSvc.loadCatalog().then(() => {
        $scope.families = pricingSvc.families;
        buildBenchmarkTypes();
        if ($scope.$parent.cognitoSvc && $scope.$parent.cognitoSvc.isAdmin()) {
          $scope.refreshBenchmarkStatus(true);
          loadBenchmarkMisses();
        }
        $scope.$applyAsync();
      }).catch((err) => {
        console.error('Unable to load GPU catalog', err);
      });
    }

    // NOTE: the benchmark page has NO per-type capacity badge. AWS scores a request
    // CONFIGURATION (a set of types), and limits new configurations to ~10 per 24h
    // (MaxConfigLimitExceeded, non-increasable). The benchmark list is the full ~66-type
    // catalog, so scoring per type — especially via Select-all/Reset — would mint dozens
    // of configurations in one action and exhaust the 24h budget. The capacity signal for
    // benchmark launches is the one-config score of the FULL selection, computed in
    // confirmBenchmark and surfaced as the launch-confirm warning below.

    // Per-type spot capacity state, populated in confirmBenchmark. benchmarkScoresLoading
    // gates "Confirm and launch" until the per-type scores settle (or a 5s timeout);
    // benchmarkLowTypes lists any low-scoring types with their best region. Advisory only —
    // the warning NEVER blocks the launch.
    $scope.benchmarkScoresLoading = false;
    $scope.benchmarkLowTypes = [];

    var cognitoReady = $scope.$parent.cognitoSvc && $scope.$parent.cognitoSvc.onReady;
    if (cognitoReady && typeof cognitoReady.then === 'function') {
      cognitoReady.then(initBenchmarkControl, initBenchmarkControl);
    } else {
      initBenchmarkControl();
    }

    $scope.onReady = function() {
      $scope.$parent.startApp();

      if (!!$routeParams.basePath) {
        $scope.basePath = $routeParams.basePath;
        console.log($scope.basePath);
      }
    };

    $scope.$on('$routeChangeSuccess', function() {
       benchmarkLeaving = false; // a cancelled navigation must not leave polling disabled
       $scope.onReady();
    });
  }])
  ;